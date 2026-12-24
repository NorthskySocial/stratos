import { describe, expect, it } from 'vitest'
import {
  acceptAppointment,
  approve,
  cancel,
  execute,
  propose,
} from '../src/shared-resource/keepers/proposals.js'
import {
  restoreKeeper,
  type RecoveryRequest,
  type VerifiedRecoveryEvidence,
} from '../src/shared-resource/keepers/recovery.js'
import type {
  CriticalAction,
  GovernanceResult,
  HumanActor,
  KeeperGovernance,
  ProposalIntent,
} from '../src/shared-resource/keepers/types.js'

const rei = {
  kind: 'human',
  did: 'did:example:rei',
  subjectId: 'rei',
} satisfies HumanActor
const reiAlias = { ...rei, did: 'did:example:rei-alias' }
const asuka = {
  kind: 'human',
  did: 'did:example:asuka',
  subjectId: 'asuka',
} satisfies HumanActor
const misato = {
  kind: 'human',
  did: 'did:example:misato',
  subjectId: 'misato',
} satisfies HumanActor
const ritsuko = {
  kind: 'human',
  did: 'did:example:ritsuko',
  subjectId: 'ritsuko',
} satisfies HumanActor
const service = { kind: 'service', did: rei.did } as const
const application = { kind: 'application', appId: 'nerv' } as const
const groupKeeper = { ...misato, groupRole: 'keeper' }
const repository = {
  sharedDid: 'did:example:nerv',
  repositoryDid: 'did:example:nerv-repository',
}
const nowMs = 1_800_000_000_000
const expiresAtMs = nowMs + 60_000
const appointment = {
  kind: 'appoint-keeper',
  targetDid: misato.did,
} satisfies CriticalAction
const deletion = { kind: 'delete-repository' } satisfies CriticalAction
const transfer = {
  kind: 'transfer-stewardship',
  targetDid: misato.did,
} satisfies CriticalAction

function governance(
  overrides: Partial<KeeperGovernance> = {},
): KeeperGovernance {
  return {
    repository,
    governanceVersion: 1,
    phase: 'ordinary',
    maxProposalLifetimeMs: 60_000,
    directKeepers: [rei, asuka],
    proposals: [],
    recoveryMandates: [],
    ...overrides,
  }
}

function intent(action: CriticalAction, state = governance()): ProposalIntent {
  return {
    proposalId: 'nerv-proposal',
    repository: state.repository,
    governanceVersion: state.governanceVersion,
    action,
  }
}

function applied<Effect>(result: GovernanceResult<Effect>) {
  expect(result.kind).toBe('applied')
  if (result.kind !== 'applied') throw new Error('Expected a governance effect')
  return result
}

function denied<Effect>(
  result: GovernanceResult<Effect>,
  state: KeeperGovernance,
) {
  expect(result).toStrictEqual({ kind: 'denied', state })
  expect(result.state).toBe(state)
}

function approved(
  state: KeeperGovernance,
  proposal: ProposalIntent,
): KeeperGovernance {
  const pending = applied(
    propose(state, proposal, rei, nowMs, expiresAtMs),
  ).state
  return applied(approve(pending, proposal, asuka, nowMs)).state
}

describe('keeper proposals', () => {
  it('denies approval and acceptance from nonhuman actors carrying matching human fields', () => {
    const state = governance()
    const proposal = intent(appointment)
    const pending = applied(
      propose(state, proposal, rei, nowMs, expiresAtMs),
    ).state
    for (const actor of [service, application]) {
      const keeperClaim = { ...asuka, ...actor, did: asuka.did }
      const incomingClaim = { ...misato, ...actor, did: misato.did }
      denied(approve(pending, proposal, keeperClaim, nowMs), pending)
      denied(
        acceptAppointment(pending, proposal, incomingClaim, nowMs),
        pending,
      )
    }
  })

  it('denies a second approval from the same DID with a different subject binding', () => {
    const alternateBinding = { ...rei, subjectId: asuka.subjectId }
    const state = governance({ directKeepers: [rei, alternateBinding] })
    const proposal = intent(deletion)
    const pending = applied(
      propose(state, proposal, rei, nowMs, expiresAtMs),
    ).state
    denied(approve(pending, proposal, alternateBinding, nowMs), pending)
  })

  it('denies appointment acceptance from the target of a stewardship transfer', () => {
    const state = governance()
    const proposal = intent(transfer)
    const pending = applied(
      propose(state, proposal, rei, nowMs, expiresAtMs),
    ).state
    denied(acceptAppointment(pending, proposal, misato, nowMs), pending)
  })

  it('matches a deletion by kind and projects no target in stored or emitted intent', () => {
    const state = governance()
    const proposal = intent(deletion)
    const enriched = {
      ...proposal,
      action: { ...deletion, targetDid: misato.did },
    }
    const pending = {
      intent: proposal,
      proposer: rei,
      expiresAtMs,
      status: 'pending',
    }
    const proposed = applied(propose(state, enriched, rei, nowMs, expiresAtMs))
    expect(proposed).toStrictEqual({
      kind: 'applied',
      state: { ...state, proposals: [pending] },
      effect: { kind: 'governance-proposed', intent: proposal },
    })
    const confirmed = applied(approve(proposed.state, enriched, asuka, nowMs))
    expect(confirmed).toStrictEqual({
      kind: 'applied',
      state: { ...state, proposals: [{ ...pending, approver: asuka }] },
      effect: { kind: 'governance-approved', intent: proposal },
    })
    expect(execute(confirmed.state, enriched, nowMs)).toStrictEqual({
      kind: 'applied',
      state: {
        ...state,
        governanceVersion: 2,
        proposals: [{ ...pending, approver: asuka, status: 'executed' }],
      },
      effect: { kind: 'governance-executed', intent: proposal },
    })
  })

  it('keeps unrelated proposals through every event and rejects a rewritten stale version', () => {
    const state = governance()
    const other = { ...intent(deletion), proposalId: 'other-proposal' }
    const proposal = intent(appointment)
    const first = applied(propose(state, other, rei, nowMs, expiresAtMs))
    const otherPending = {
      intent: other,
      proposer: rei,
      expiresAtMs,
      status: 'pending',
    }
    expect(first).toStrictEqual({
      kind: 'applied',
      state: { ...state, proposals: [otherPending] },
      effect: { kind: 'governance-proposed', intent: other },
    })

    const proposed = applied(
      propose(first.state, proposal, rei, nowMs, expiresAtMs),
    )
    const pending = {
      intent: proposal,
      proposer: rei,
      expiresAtMs,
      status: 'pending',
    }
    expect(proposed).toStrictEqual({
      kind: 'applied',
      state: { ...state, proposals: [otherPending, pending] },
      effect: { kind: 'governance-proposed', intent: proposal },
    })
    const confirmed = applied(approve(proposed.state, proposal, asuka, nowMs))
    const approvedAppointment = { ...pending, approver: asuka }
    expect(confirmed).toStrictEqual({
      kind: 'applied',
      state: { ...state, proposals: [otherPending, approvedAppointment] },
      effect: { kind: 'governance-approved', intent: proposal },
    })
    const accepted = applied(
      acceptAppointment(confirmed.state, proposal, misato, nowMs),
    )
    const acceptedAppointment = { ...approvedAppointment, acceptance: misato }
    expect(accepted).toStrictEqual({
      kind: 'applied',
      state: { ...state, proposals: [otherPending, acceptedAppointment] },
      effect: { kind: 'appointment-accepted', intent: proposal },
    })
    expect(cancel(accepted.state, proposal, rei, nowMs)).toStrictEqual({
      kind: 'applied',
      state: {
        ...state,
        proposals: [
          otherPending,
          { ...acceptedAppointment, status: 'cancelled' },
        ],
      },
      effect: { kind: 'governance-cancelled', intent: proposal },
    })
    const executed = applied(execute(accepted.state, proposal, nowMs))
    expect(executed).toStrictEqual({
      kind: 'applied',
      state: {
        ...state,
        governanceVersion: 2,
        directKeepers: [rei, asuka, misato],
        proposals: [
          otherPending,
          { ...acceptedAppointment, status: 'executed' },
        ],
      },
      effect: { kind: 'governance-executed', intent: proposal },
    })
    denied(
      cancel(executed.state, { ...other, governanceVersion: 2 }, rei, nowMs),
      executed.state,
    )
  })

  it('denies bootstrap transitions on imported proposal and roster combinations', () => {
    const state = governance()
    const proposal = intent(appointment)
    const bootstrap = { ...state, phase: 'initial-bootstrap' } as const
    denied(propose(bootstrap, proposal, rei, nowMs, expiresAtMs), bootstrap)

    const pending = applied(
      propose(state, proposal, rei, nowMs, expiresAtMs),
    ).state
    const importedPending = { ...pending, phase: 'initial-bootstrap' } as const
    denied(approve(importedPending, proposal, asuka, nowMs), importedPending)

    const accept = applied(
      acceptAppointment(pending, proposal, misato, nowMs),
    ).state
    const importedAccepted = { ...accept, phase: 'initial-bootstrap' } as const
    denied(execute(importedAccepted, proposal, nowMs), importedAccepted)

    const deleteIntent = intent(deletion)
    const deletePending = applied(
      propose(state, deleteIntent, rei, nowMs, expiresAtMs),
    ).state
    const bootstrapDelete = {
      ...deletePending,
      phase: 'initial-bootstrap',
      directKeepers: [rei],
    } as const
    denied(execute(bootstrapDelete, deleteIntent, nowMs), bootstrapDelete)
  })

  it('denies execution when the governance version cannot advance safely', () => {
    const state = governance({ governanceVersion: Number.MAX_SAFE_INTEGER })
    const proposal = intent(deletion, state)
    const confirmed = approved(state, proposal)
    const snapshot = structuredClone({ confirmed, proposal })
    denied(execute(confirmed, proposal, nowMs), confirmed)
    expect({ confirmed, proposal }).toStrictEqual(snapshot)
  })

  it('records appointment acceptance and two approvals before executing exactly once', () => {
    const state = governance()
    const proposal = intent(appointment)
    const proposed = applied(propose(state, proposal, rei, nowMs, expiresAtMs))
    expect(proposed.effect).toEqual({
      kind: 'governance-proposed',
      intent: proposal,
    })
    expect(proposed.state.proposals).toEqual([
      { intent: proposal, expiresAtMs, proposer: rei, status: 'pending' },
    ])
    expect(state.proposals).toEqual([])
    const accepted = applied(
      acceptAppointment(proposed.state, proposal, misato, nowMs),
    )
    expect(accepted.effect).toEqual({
      kind: 'appointment-accepted',
      intent: proposal,
    })
    expect(accepted.state.directKeepers).toEqual([rei, asuka])
    denied(execute(accepted.state, proposal, nowMs), accepted.state)
    denied(approve(accepted.state, proposal, misato, nowMs), accepted.state)
    denied(
      acceptAppointment(accepted.state, proposal, misato, nowMs),
      accepted.state,
    )

    const approvalOnly = applied(
      approve(proposed.state, proposal, asuka, nowMs),
    )
    denied(execute(approvalOnly.state, proposal, nowMs), approvalOnly.state)
    const approval = applied(approve(accepted.state, proposal, asuka, nowMs))
    expect(approval.effect).toEqual({
      kind: 'governance-approved',
      intent: proposal,
    })
    expect(approval.state.directKeepers).toEqual([rei, asuka])
    denied(approve(approval.state, proposal, asuka, nowMs), approval.state)

    const completion = applied(
      execute(approval.state, proposal, expiresAtMs - 1),
    )
    expect(completion).toEqual({
      kind: 'applied',
      state: {
        ...state,
        governanceVersion: 2,
        directKeepers: [rei, asuka, misato],
        proposals: [
          {
            intent: proposal,
            expiresAtMs,
            proposer: rei,
            approver: asuka,
            acceptance: misato,
            status: 'executed',
          },
        ],
      },
      effect: { kind: 'governance-executed', intent: proposal },
    })
    denied(execute(completion.state, proposal, nowMs), completion.state)
    const consumed = { ...completion.state, governanceVersion: 1 }
    denied(execute(consumed, proposal, nowMs), consumed)
  })

  it('requires direct appointment and distinct human subjects', () => {
    const state = governance({ directKeepers: [rei, reiAlias, asuka] })
    const proposal = intent(deletion)
    const pending = applied(
      propose(state, proposal, rei, nowMs, expiresAtMs),
    ).state
    for (const actor of [
      rei,
      reiAlias,
      service,
      application,
      groupKeeper,
      { ...asuka, subjectId: 'other' },
    ]) {
      denied(approve(pending, proposal, actor, nowMs), pending)
    }
    for (const actor of [service, application, groupKeeper]) {
      denied(propose(state, proposal, actor, nowMs, expiresAtMs), state)
    }
    const valid = applied(approve(pending, proposal, asuka, nowMs)).state
    expect(applied(execute(valid, proposal, nowMs)).effect).toEqual({
      kind: 'governance-executed',
      intent: proposal,
    })
  })

  it('binds each operation to proposal ID, repository, version, action and target', () => {
    const state = governance()
    const proposal = intent(appointment)
    const pending = applied(
      propose(state, proposal, rei, nowMs, expiresAtMs),
    ).state
    const confirmed = applied(
      acceptAppointment(approved(state, proposal), proposal, misato, nowMs),
    ).state
    expect(applied(execute(confirmed, proposal, nowMs)).effect).toEqual({
      kind: 'governance-executed',
      intent: proposal,
    })
    denied(
      propose(
        pending,
        { ...proposal, action: deletion },
        rei,
        nowMs,
        expiresAtMs,
      ),
      pending,
    )
    for (const changed of [
      { ...proposal, proposalId: 'other' },
      { ...proposal, governanceVersion: 2 },
      {
        ...proposal,
        repository: { ...repository, sharedDid: 'did:example:wille' },
      },
      {
        ...proposal,
        repository: { ...repository, repositoryDid: 'did:example:other-repo' },
      },
      { ...proposal, action: transfer },
      { ...proposal, action: deletion },
      { ...proposal, action: { ...appointment, targetDid: ritsuko.did } },
    ]) {
      denied(approve(pending, changed, asuka, nowMs), pending)
      denied(acceptAppointment(pending, changed, misato, nowMs), pending)
      denied(cancel(pending, changed, rei, nowMs), pending)
      denied(execute(confirmed, changed, nowMs), confirmed)
    }
    for (const actor of [
      service,
      application,
      asuka,
      ritsuko,
      { ...reiAlias, did: misato.did },
    ]) {
      denied(acceptAppointment(pending, proposal, actor, nowMs), pending)
    }
  })

  it('stores and emits only declared proposal fields', () => {
    const state = governance()
    const proposal = intent(appointment)
    const input = {
      ...proposal,
      privateNote: 'private intent',
      repository: { ...repository, privateNote: 'private repository' },
      action: { ...appointment, privateNote: 'private action' },
    }
    const proposed = applied(propose(state, input, rei, nowMs, expiresAtMs))
    expect(proposed.state.proposals).toStrictEqual([
      { intent: proposal, expiresAtMs, proposer: rei, status: 'pending' },
    ])
    expect(proposed.effect).toStrictEqual({
      kind: 'governance-proposed',
      intent: proposal,
    })

    const accepted = applied(
      acceptAppointment(proposed.state, input, misato, nowMs),
    )
    expect(accepted.effect).toStrictEqual({
      kind: 'appointment-accepted',
      intent: proposal,
    })
    const approval = applied(approve(accepted.state, input, asuka, nowMs))
    expect(approval.effect).toStrictEqual({
      kind: 'governance-approved',
      intent: proposal,
    })
    expect(
      applied(cancel(approval.state, input, rei, nowMs)).effect,
    ).toStrictEqual({
      kind: 'governance-cancelled',
      intent: proposal,
    })
    expect(applied(execute(approval.state, input, nowMs)).effect).toStrictEqual(
      {
        kind: 'governance-executed',
        intent: proposal,
      },
    )
  })

  it('keeps repository decisions independent even when proposal IDs match', () => {
    const state = governance()
    const first = intent(deletion)
    const other = governance({
      repository: {
        ...repository,
        repositoryDid: 'did:example:wille-repository',
      },
    })
    const second = intent(deletion, other)
    const firstApproved = approved(state, first)
    const secondApproved = approved(other, second)
    denied(execute(secondApproved, first, nowMs), secondApproved)
    denied(execute(firstApproved, second, nowMs), firstApproved)
    expect(applied(execute(firstApproved, first, nowMs)).effect.intent).toEqual(
      first,
    )
    expect(
      applied(execute(secondApproved, second, nowMs)).effect.intent,
    ).toEqual(second)
  })

  it('checks current direct appointments and governance version at execution', () => {
    const proposal = intent(transfer)
    const confirmed = approved(governance(), proposal)
    for (const state of [
      { ...confirmed, directKeepers: [rei, misato] },
      { ...confirmed, directKeepers: [asuka, misato] },
      { ...confirmed, directKeepers: [rei, { ...asuka, subjectId: 'other' }] },
      { ...confirmed, governanceVersion: 2 },
    ]) {
      denied(execute(state, proposal, nowMs), state)
    }
    const result = applied(execute(confirmed, proposal, nowMs))
    expect(result.effect).toEqual({
      kind: 'governance-executed',
      intent: proposal,
    })
    expect(result.state.directKeepers).toEqual([rei, asuka])
  })

  it('rejects invalid times and expires at equality', () => {
    const state = governance()
    const proposal = intent(appointment)
    for (const invalidExpiry of [
      nowMs - 1,
      nowMs,
      expiresAtMs + 1,
      nowMs + 0.5,
      Infinity,
    ]) {
      denied(propose(state, proposal, rei, nowMs, invalidExpiry), state)
    }
    denied(propose(state, proposal, rei, nowMs + 0.5, expiresAtMs), state)
    const invalidBound = governance({ maxProposalLifetimeMs: Infinity })
    denied(
      propose(invalidBound, proposal, rei, nowMs, expiresAtMs),
      invalidBound,
    )

    const pending = approved(state, proposal)
    const proposed = applied(
      propose(state, proposal, rei, nowMs, expiresAtMs),
    ).state
    denied(approve(proposed, proposal, asuka, expiresAtMs), proposed)
    denied(acceptAppointment(pending, proposal, misato, expiresAtMs), pending)
    const confirmed = applied(
      acceptAppointment(pending, proposal, misato, nowMs),
    ).state
    denied(execute(confirmed, proposal, nowMs + 0.5), confirmed)
    denied(execute(confirmed, proposal, expiresAtMs), confirmed)
    denied(execute(confirmed, proposal, expiresAtMs + 1), confirmed)
  })

  it('allows the current proposer to cancel and prevents reuse of the proposal ID', () => {
    const proposal = intent(deletion)
    const confirmed = approved(governance(), proposal)
    denied(cancel(confirmed, proposal, asuka, nowMs), confirmed)
    const cancelled = applied(cancel(confirmed, proposal, rei, nowMs))
    expect(cancelled.effect).toEqual({
      kind: 'governance-cancelled',
      intent: proposal,
    })
    expect(cancelled.state.proposals).toEqual([
      {
        intent: proposal,
        expiresAtMs,
        proposer: rei,
        approver: asuka,
        status: 'cancelled',
      },
    ])
    denied(execute(cancelled.state, proposal, nowMs), cancelled.state)
    denied(cancel(cancelled.state, proposal, rei, nowMs), cancelled.state)
    denied(
      propose(cancelled.state, proposal, rei, nowMs, expiresAtMs),
      cancelled.state,
    )
  })

  it('limits initial bootstrap to a second distinct human with separate acceptance', () => {
    const state = governance({
      phase: 'initial-bootstrap',
      directKeepers: [rei],
    })
    for (const action of [
      deletion,
      transfer,
      { kind: 'remove-keeper', targetDid: rei.did },
      { ...appointment, targetDid: rei.did },
    ] satisfies CriticalAction[]) {
      denied(propose(state, intent(action), rei, nowMs, expiresAtMs), state)
    }
    const aliasProposal = intent({ ...appointment, targetDid: reiAlias.did })
    const aliasPending = applied(
      propose(state, aliasProposal, rei, nowMs, expiresAtMs),
    ).state
    denied(
      acceptAppointment(aliasPending, aliasProposal, reiAlias, nowMs),
      aliasPending,
    )
    const proposal = intent(appointment)
    const pending = applied(
      propose(state, proposal, rei, nowMs, expiresAtMs),
    ).state
    denied(execute(pending, proposal, nowMs), pending)
    denied(approve(pending, proposal, misato, nowMs), pending)
    const accepted = applied(
      acceptAppointment(pending, proposal, misato, nowMs),
    ).state
    expect(applied(execute(accepted, proposal, nowMs))).toEqual({
      kind: 'applied',
      state: {
        ...state,
        phase: 'ordinary',
        governanceVersion: 2,
        directKeepers: [rei, misato],
        proposals: [
          {
            intent: proposal,
            expiresAtMs,
            proposer: rei,
            acceptance: misato,
            status: 'executed',
          },
        ],
      },
      effect: { kind: 'governance-executed', intent: proposal },
    })
    const imported = { ...accepted, phase: 'ordinary' } as const
    denied(execute(imported, proposal, nowMs), imported)
  })

  it('removes a keeper with two remaining and defers decisions below the floor', () => {
    const state = governance({ directKeepers: [rei, asuka, misato] })
    const proposal = intent({ kind: 'remove-keeper', targetDid: asuka.did })
    const confirmed = approved(state, proposal)
    const removal = applied(execute(confirmed, proposal, nowMs))
    expect(removal.state.directKeepers).toEqual([rei, misato])
    expect(removal.effect).toEqual({
      kind: 'governance-executed',
      intent: proposal,
    })

    for (const directKeepers of [
      [rei, asuka],
      [rei, asuka, reiAlias],
    ]) {
      const atFloor = approved(governance({ directKeepers }), proposal)
      const snapshot = structuredClone({ atFloor, proposal })
      const result = execute(atFloor, proposal, nowMs)
      expect(result).toStrictEqual({
        kind: 'policy-decision-required',
        state: atFloor,
      })
      expect(result.state).toBe(atFloor)
      expect({ atFloor, proposal }).toStrictEqual(snapshot)
    }
    const absent = intent({ kind: 'remove-keeper', targetDid: ritsuko.did })
    const approvedAbsent = approved(state, absent)
    const snapshot = structuredClone({ approvedAbsent, absent })
    denied(execute(approvedAbsent, absent, nowMs), approvedAbsent)
    expect({ approvedAbsent, absent }).toStrictEqual(snapshot)
  })

  it('defers removal when the remaining subjects share one DID', () => {
    const alternateBinding = { ...rei, subjectId: ritsuko.subjectId }
    const state = governance({ directKeepers: [rei, alternateBinding, asuka] })
    const proposal = intent({ kind: 'remove-keeper', targetDid: asuka.did })
    const confirmed = approved(state, proposal)
    const snapshot = structuredClone({ confirmed, proposal })

    const result = execute(confirmed, proposal, nowMs)
    expect(result).toStrictEqual({
      kind: 'policy-decision-required',
      state: confirmed,
    })
    expect(result.state).toBe(confirmed)
    expect({ confirmed, proposal }).toStrictEqual(snapshot)
  })

  it('allows removal when a remaining pair can form quorum among other keepers', () => {
    const alternateBinding = { ...rei, subjectId: asuka.subjectId }
    const state = governance({
      directKeepers: [alternateBinding, rei, asuka, misato],
    })
    const proposal = intent({ kind: 'remove-keeper', targetDid: misato.did })
    const confirmed = approved(state, proposal)

    expect(execute(confirmed, proposal, nowMs)).toStrictEqual({
      kind: 'applied',
      state: {
        ...state,
        governanceVersion: 2,
        directKeepers: [alternateBinding, rei, asuka],
        proposals: [
          {
            intent: proposal,
            proposer: rei,
            approver: asuka,
            expiresAtMs,
            status: 'executed',
          },
        ],
      },
      effect: { kind: 'governance-executed', intent: proposal },
    })
  })
})

describe('named keeper recovery', () => {
  const mandate = {
    mandateId: 'misato-recovery',
    keeper: misato,
    operatorAssistance: 'disabled',
  } as const
  const request: RecoveryRequest = {
    operationId: 'restore-misato',
    repository,
    targetDid: misato.did,
    reason: 'access-lost',
  }
  const evidence: VerifiedRecoveryEvidence = {
    kind: 'designated',
    mandateId: mandate.mandateId,
    repository,
    governanceVersion: 1,
    targetDid: misato.did,
    presenter: ritsuko,
  }

  it('denies recovery by nonhuman actors carrying the verified presenter fields', () => {
    const state = governance({ recoveryMandates: [mandate] })
    for (const actor of [service, application]) {
      const presenterClaim = { ...ritsuko, ...actor, did: ritsuko.did }
      denied(restoreKeeper(state, request, presenterClaim, evidence), state)
    }
  })

  it('denies recovery when the governance version cannot advance safely', () => {
    const state = governance({
      governanceVersion: Number.MAX_SAFE_INTEGER,
      recoveryMandates: [mandate],
    })
    const currentEvidence = {
      ...evidence,
      governanceVersion: state.governanceVersion,
    }
    const snapshot = structuredClone({
      state,
      request,
      ritsuko,
      currentEvidence,
    })
    denied(restoreKeeper(state, request, ritsuko, currentEvidence), state)
    expect({ state, request, ritsuko, currentEvidence }).toStrictEqual(snapshot)
  })

  it('restores only the named keeper and emits scoped audit and notification effects', () => {
    const state = governance({ recoveryMandates: [mandate] })
    const pending = approved(state, intent(deletion))
    const restored = applied(restoreKeeper(pending, request, ritsuko, evidence))
    expect(restored).toEqual({
      kind: 'applied',
      state: {
        ...pending,
        governanceVersion: 2,
        directKeepers: [rei, asuka, misato],
      },
      effect: {
        audit: {
          kind: 'keeper-restored',
          operationId: request.operationId,
          repository,
          method: 'designated',
          reason: 'access-lost',
        },
        notification: {
          kind: 'keeper-restored',
          operationId: request.operationId,
          repository,
          recipientDid: misato.did,
        },
      },
    })
    denied(
      restoreKeeper(restored.state, request, ritsuko, evidence),
      restored.state,
    )
    denied(
      restoreKeeper(restored.state, request, ritsuko, {
        ...evidence,
        governanceVersion: 2,
      }),
      restored.state,
    )
    denied(execute(restored.state, intent(deletion), nowMs), restored.state)
    denied(
      propose(
        restored.state,
        intent(deletion, restored.state),
        ritsuko,
        nowMs,
        expiresAtMs,
      ),
      restored.state,
    )
  })

  it('requires recovery evidence, a reason, and the matching scope, presenter and mandate', () => {
    const state = governance({ recoveryMandates: [mandate] })
    denied(restoreKeeper(state, request, ritsuko, undefined), state)
    for (const actor of [
      service,
      application,
      rei,
      { ...ritsuko, subjectId: 'other' },
    ]) {
      denied(restoreKeeper(state, request, actor, evidence), state)
    }
    const blankReason = {
      ...request,
      reason: '  ',
    } as unknown as RecoveryRequest
    denied(restoreKeeper(state, blankReason, ritsuko, evidence), state)
    for (const changed of [
      { operationId: request.operationId, repository, targetDid: misato.did },
      { ...request, operationId: '' },
      { ...request, targetDid: asuka.did },
      {
        ...request,
        repository: { ...repository, sharedDid: 'did:example:wille' },
      },
    ]) {
      denied(restoreKeeper(state, changed, ritsuko, evidence), state)
    }
    for (const changed of [
      { ...evidence, mandateId: 'other' },
      { ...evidence, governanceVersion: 2 },
      { ...evidence, targetDid: asuka.did },
      {
        ...evidence,
        repository: { ...repository, repositoryDid: 'did:example:other-repo' },
      },
    ]) {
      denied(restoreKeeper(state, request, ritsuko, changed), state)
    }
    denied(
      restoreKeeper(state, { ...request, targetDid: ritsuko.did }, ritsuko, {
        ...evidence,
        targetDid: ritsuko.did,
      }),
      state,
    )
  })

  it('requires operator assistance to be enabled for this mandate', () => {
    const state = governance({ recoveryMandates: [mandate] })
    const assisted = { ...evidence, kind: 'operator-assisted' } as const
    denied(restoreKeeper(state, request, ritsuko, assisted), state)
    const enabled = {
      ...state,
      recoveryMandates: [{ ...mandate, operatorAssistance: 'enabled' }],
    } satisfies KeeperGovernance
    denied(restoreKeeper(enabled, request, ritsuko, undefined), enabled)
    expect(
      applied(restoreKeeper(enabled, request, ritsuko, assisted)),
    ).toStrictEqual({
      kind: 'applied',
      state: {
        ...enabled,
        governanceVersion: 2,
        directKeepers: [rei, asuka, misato],
      },
      effect: {
        audit: {
          kind: 'keeper-restored',
          operationId: request.operationId,
          repository,
          method: 'operator-assisted',
          reason: 'access-lost',
        },
        notification: {
          kind: 'keeper-restored',
          operationId: request.operationId,
          repository,
          recipientDid: misato.did,
        },
      },
    })
    const bootstrap = governance({
      phase: 'initial-bootstrap',
      directKeepers: [rei],
      recoveryMandates: [mandate],
    })
    denied(restoreKeeper(bootstrap, request, ritsuko, evidence), bootstrap)
  })

  it('records the recovery reason only in audit and projects the declared repository scope', () => {
    const enrichedRepository = {
      ...repository,
      privateNote: 'private repository',
    }
    const state = governance({
      repository: enrichedRepository,
      recoveryMandates: [mandate],
    })
    const input = { ...request, repository: enrichedRepository }
    const accessLoss = applied(
      restoreKeeper(state, input, ritsuko, evidence),
    ).effect
    const compromised = applied(
      restoreKeeper(
        state,
        { ...input, reason: 'identity-compromised' },
        ritsuko,
        evidence,
      ),
    ).effect

    expect(accessLoss).toStrictEqual({
      audit: {
        kind: 'keeper-restored',
        operationId: request.operationId,
        repository,
        method: 'designated',
        reason: 'access-lost',
      },
      notification: {
        kind: 'keeper-restored',
        operationId: request.operationId,
        repository,
        recipientDid: misato.did,
      },
    })
    expect(compromised.audit).toStrictEqual({
      ...accessLoss.audit,
      reason: 'identity-compromised',
    })
    expect(compromised.notification).toStrictEqual(accessLoss.notification)
  })

  it('denies ambiguous recovery mandate IDs regardless of entry order', () => {
    const enabled = { ...mandate, operatorAssistance: 'enabled' } as const
    const assisted = { ...evidence, kind: 'operator-assisted' } as const
    for (const recoveryMandates of [
      [mandate, enabled],
      [enabled, mandate],
    ]) {
      const state = governance({ recoveryMandates })
      const snapshot = structuredClone(state)
      denied(restoreKeeper(state, request, ritsuko, assisted), state)
      expect(state).toStrictEqual(snapshot)
      denied(restoreKeeper(state, request, ritsuko, evidence), state)
      expect(state).toStrictEqual(snapshot)
    }
  })
})
