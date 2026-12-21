import { assert, describe, expect, it } from 'vitest'
import {
  checkDelivery,
  recordDelivery,
  viewPlacementStatus,
} from '../src/shared-resource/publication/delivery.js'
import {
  saveEdit,
  sharePlacement,
  startPublication,
  unsharePlacement,
} from '../src/shared-resource/publication/edits.js'
import type {
  AudienceGrant,
  Attribution,
  DeliveryKey,
  EditDecisions,
  EditDraft,
  LifecycleDecision,
  PlacementAuthority,
  PublicationState,
} from '../src/shared-resource/publication/types.js'

const resource = {
  sharedDid: 'did:web:bebop.example',
  resourceId: 'flight-plan',
}
const otherResource = { ...resource, resourceId: 'cargo-list' }
const sixth = { token: 'six', ordinal: 6 }
const seventh = { token: 'seven', ordinal: 7 }
const eighth = { token: 'eight', ordinal: 8 }
const JET_DID = 'did:web:jet.example'
const FAYE_DID = 'did:web:faye.example'
const allowed = {
  resource,
  attribution: {
    actor: { kind: 'human', did: FAYE_DID, subjectId: 'faye' },
    representedDid: FAYE_DID,
  },
} as const
const open = {
  resource,
  serving: 'eligible',
  editing: 'open',
  publication: 'open',
} as const
const archived = { ...open, editing: 'frozen', publication: 'frozen' } as const

function audience(skey: string): AudienceGrant {
  const spaceUri = `at:space/did:web:bebop.example/zone.stratos.space.feed/${skey}`
  return {
    placement: {
      spaceUri,
      placementUri: `${spaceUri}/${JET_DID}/app.bsky.feed.post/flight-plan`,
    },
    grant: { grantId: skey, generation: 1 },
  }
}

const workshop = audience('workshop')
const planning = audience('planning')
const newPlanning = { ...planning, grant: { ...planning.grant, generation: 2 } }

function authority(
  audience: AudienceGrant,
  operation: PlacementAuthority['operation'],
): PlacementAuthority {
  return { resource, placement: audience.placement, operation }
}

function seed(): PublicationState {
  return startPublication(resource, {
    revision: sixth,
    content: 'Original flight plan',
  })
}

function draft(state: PublicationState, token = seventh.token): EditDraft {
  return {
    expectedHead: state.head.revision,
    audienceVersion: state.audienceVersion,
    token,
    content: 'Updated flight plan',
  }
}

function decisions(
  state: PublicationState,
  attribution: Attribution = allowed.attribution,
): EditDecisions {
  return {
    authority: { resource, attribution },
    lifecycle: open,
    review: {
      resource,
      attribution,
      audienceVersion: state.audienceVersion,
      reviewed: state.audience,
    },
  }
}

function expectRejectedSave(
  state: PublicationState,
  proposed: EditDraft,
  editDecisions: EditDecisions,
  kind: 'review-required' | 'invalid-revision',
): void {
  const snapshot = structuredClone({ state, proposed, editDecisions })
  expect(saveEdit(state, proposed, editDecisions)).toEqual({ kind })
  expect({ state, proposed, editDecisions }).toEqual(snapshot)
}

function share(
  state: PublicationState,
  grant: AudienceGrant,
): PublicationState {
  const result = sharePlacement(state, grant, authority(grant, 'share'), open)
  assert(result.kind === 'shared')
  return result.state
}

function unshare(
  state: PublicationState,
  grant: AudienceGrant,
): PublicationState {
  const result = unsharePlacement(state, grant, authority(grant, 'unshare'))
  assert(result.kind === 'unshared')
  return result.state
}

function edit(
  state: PublicationState,
  token = seventh.token,
): PublicationState {
  const result = saveEdit(state, draft(state, token), decisions(state))
  assert(result.kind === 'accepted')
  return result.state
}

function job(audience: AudienceGrant, revision = seventh): DeliveryKey {
  return { resource, ...audience, revision }
}

function succeed(state: PublicationState, key: DeliveryKey): PublicationState {
  const result = recordDelivery(state, key, 'successful', open)
  assert(result.kind === 'successful')
  expect(result).toHaveProperty('confirmed', key)
  return result.state
}

function fail(state: PublicationState, key: DeliveryKey): PublicationState {
  const result = recordDelivery(state, key, 'failed', open)
  assert(result.kind === 'failed')
  return result.state
}

function twoAudiences(): PublicationState {
  const shared = share(share(seed(), workshop), planning)
  return succeed(succeed(shared, job(workshop, sixth)), job(planning, sixth))
}

describe('guarded publication edits', () => {
  it('accepts one concurrent save, attributes the contributor and preserves the other draft', () => {
    const initial = twoAudiences()
    const first = draft(initial)
    const second = {
      ...draft(initial, 'alternate'),
      content: 'Alternate course for Bebop',
    }
    const saved = saveEdit(initial, first, decisions(initial))
    assert(saved.kind === 'accepted')
    const acceptedSnapshot = structuredClone(saved.state)
    const losingDraft = structuredClone(second)
    const reviewed = decisions(initial)
    const reviewedSnapshot = structuredClone(reviewed)
    const conflict = saveEdit(saved.state, second, reviewed)

    expect(conflict).toEqual({ kind: 'conflict' })
    expect(saved.state).toEqual(acceptedSnapshot)
    expect(second).toEqual(losingDraft)
    expect(reviewed).toEqual(reviewedSnapshot)
    expect(second).toEqual({
      ...draft(initial, 'alternate'),
      content: 'Alternate course for Bebop',
    })
    expect(saved.state.head).toEqual({
      revision: seventh,
      content: first.content,
    })
    expect(saved.state.revisions.map(({ revision }) => revision)).toEqual([
      sixth,
      seventh,
    ])
    expect(saved.state.edits).toEqual([
      { resource, revision: seventh, attribution: allowed.attribution },
    ])
    expect(saved.state.intents.slice(2)).toEqual([
      { key: job(workshop), status: 'pending' },
      { key: job(planning), status: 'pending' },
    ])
    expect(saved.state.confirmed).toBe(initial.confirmed)
    expect(saved.state.confirmed).toEqual([
      job(workshop, sixth),
      job(planning, sixth),
    ])
  })

  it('checks edit authority before lifecycle, audience disclosure or stale guards', () => {
    const initial = twoAudiences()
    const staleDraft = { ...draft(initial), expectedHead: seventh }
    const stateSnapshot = structuredClone(initial)
    const draftSnapshot = structuredClone(staleDraft)
    for (const denied of [
      {},
      { authority: { ...allowed, resource: otherResource }, lifecycle: open },
    ]) {
      expect(saveEdit(initial, staleDraft, denied)).toEqual({
        kind: 'denied',
      })
      expect(initial).toEqual(stateSnapshot)
      expect(staleDraft).toEqual(draftSnapshot)
    }
  })

  it('requires current edit eligibility bound to this resource', () => {
    const initial = twoAudiences()
    for (const lifecycle of [
      undefined,
      archived,
      { ...open, resource: otherResource },
    ]) {
      expect(
        saveEdit(initial, draft(initial), { ...decisions(initial), lifecycle }),
      ).toEqual({ kind: 'frozen' })
    }
  })

  it('rejects absent, stale, partial, duplicated and wrong-grant audience reviews', () => {
    const initial = twoAudiences()
    const stateSnapshot = structuredClone(initial)
    const proposed = draft(initial)
    const draftSnapshot = structuredClone(proposed)
    const current = {
      resource,
      attribution: allowed.attribution,
      audienceVersion: initial.audienceVersion,
      reviewed: initial.audience,
    }
    for (const review of [
      undefined,
      { ...current, resource: otherResource },
      {
        ...current,
        attribution: { ...allowed.attribution, representedDid: JET_DID },
      },
      {
        ...current,
        attribution: { ...allowed.attribution, issuerDid: JET_DID },
      },
      {
        ...current,
        attribution: {
          ...allowed.attribution,
          actor: { ...allowed.attribution.actor, did: JET_DID },
        },
      },
      {
        ...current,
        attribution: {
          ...allowed.attribution,
          actor: { ...allowed.attribution.actor, subjectId: 'another' },
        },
      },
      { ...current, audienceVersion: current.audienceVersion - 1 },
      { ...current, reviewed: [workshop] },
      { ...current, reviewed: [workshop, workshop] },
      { ...current, reviewed: [workshop, newPlanning] },
    ]) {
      expect(
        saveEdit(initial, proposed, { ...decisions(initial), review }),
      ).toEqual({
        kind: 'review-required',
      })
      expect(initial).toEqual(stateSnapshot)
      expect(proposed).toEqual(draftSnapshot)
    }
  })

  it('guards both parts of the expected revision and the draft audience version', () => {
    const initial = twoAudiences()
    for (const stale of [
      { ...draft(initial), expectedHead: { ...sixth, ordinal: 5 } },
      { ...draft(initial), expectedHead: { ...sixth, token: 'other' } },
      { ...draft(initial), audienceVersion: initial.audienceVersion - 1 },
    ]) {
      expect(saveEdit(initial, stale, decisions(initial))).toEqual({
        kind: 'conflict',
      })
    }
  })

  it('rejects an audience review that covers every grant and repeats one', () => {
    const state = twoAudiences()
    expectRejectedSave(
      state,
      draft(state),
      {
        ...decisions(state),
        review: {
          resource,
          attribution: allowed.attribution,
          audienceVersion: state.audienceVersion,
          reviewed: [...state.audience, workshop],
        },
      },
      'review-required',
    )
  })

  it('rejects a service review carrying the human editor subject ID', () => {
    const state = twoAudiences()
    const reviewer = {
      kind: 'service',
      did: FAYE_DID,
      subjectId: allowed.attribution.actor.subjectId,
    } as const
    expectRejectedSave(
      state,
      draft(state),
      {
        ...decisions(state, { ...allowed.attribution, actor: reviewer }),
        authority: allowed,
      },
      'review-required',
    )
  })

  it('rejects a service review carrying the editor application ID', () => {
    const state = twoAudiences()
    const application = {
      actor: { kind: 'application', appId: 'bebop-planner' },
      representedDid: FAYE_DID,
      issuerDid: JET_DID,
    } as const
    const reviewer = {
      kind: 'service',
      did: JET_DID,
      appId: application.actor.appId,
    } as const
    expectRejectedSave(
      state,
      draft(state),
      {
        ...decisions(state, { ...application, actor: reviewer }),
        authority: { resource, attribution: application },
      },
      'review-required',
    )
  })

  it('rejects a human review for a service editor with the same DID', () => {
    const state = twoAudiences()
    expectRejectedSave(
      state,
      draft(state),
      {
        ...decisions(state),
        authority: {
          resource,
          attribution: {
            actor: { kind: 'service', did: FAYE_DID },
            representedDid: FAYE_DID,
          },
        },
      },
      'review-required',
    )
  })

  it('records delegated application attribution from the injected edit decision', () => {
    const initial = seed()
    const attribution = {
      actor: { kind: 'application', appId: 'bebop-planner' },
      representedDid: FAYE_DID,
      issuerDid: JET_DID,
    } as const
    const result = saveEdit(
      initial,
      draft(initial),
      decisions(initial, attribution),
    )
    assert(result.kind === 'accepted')
    expect(result.state.edits).toEqual([
      { resource, revision: seventh, attribution },
    ])
    const otherApp = {
      ...attribution,
      actor: { ...attribution.actor, appId: 'another' },
    }
    expect(
      saveEdit(initial, draft(initial), {
        ...decisions(initial, attribution),
        authority: { resource, attribution: otherApp },
      }),
    ).toEqual({ kind: 'review-required' })
    expect(
      saveEdit(initial, draft(initial), {
        ...decisions(initial, attribution),
        authority: allowed,
      }),
    ).toEqual({ kind: 'review-required' })
  })

  it('denies incomplete application attribution even when authority and review agree', () => {
    const initial = twoAudiences()
    const proposed = draft(initial)
    const stateSnapshot = structuredClone(initial)
    const draftSnapshot = structuredClone(proposed)
    // @ts-expect-error Exercise a malformed authority fact with an absent issuer.
    const incomplete: Attribution = {
      actor: { kind: 'application', appId: 'bebop-planner' },
      representedDid: FAYE_DID,
    }
    for (const attribution of [incomplete, { ...incomplete, issuerDid: ' ' }]) {
      expect(
        saveEdit(initial, proposed, decisions(initial, attribution)),
      ).toEqual({
        kind: 'denied',
      })
      expect(initial).toEqual(stateSnapshot)
      expect(proposed).toEqual(draftSnapshot)
    }
  })

  it('binds service edit reviews to the same service DID', () => {
    const initial = seed()
    const attribution = {
      actor: { kind: 'service', did: JET_DID },
      representedDid: JET_DID,
    } as const
    expect(
      saveEdit(initial, draft(initial), decisions(initial, attribution)).kind,
    ).toBe('accepted')
    expect(
      saveEdit(initial, draft(initial), {
        ...decisions(initial, attribution),
        authority: {
          resource,
          attribution: {
            ...attribution,
            actor: { kind: 'service', did: FAYE_DID },
          },
        },
      }),
    ).toEqual({ kind: 'review-required' })
  })

  it('rejects reused revision tokens and unsafe revision ordinals', () => {
    const initial = seed()
    expect(
      saveEdit(initial, draft(initial, sixth.token), decisions(initial)),
    ).toEqual({ kind: 'invalid-revision' })
    for (const ordinal of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() =>
        startPublication(resource, {
          ...initial.head,
          revision: { ...sixth, ordinal },
        }),
      ).toThrow(
        expect.objectContaining({
          name: 'StratosValidationError',
          code: 'InvalidRevisionOrdinal',
          message: 'Invalid revision ordinal',
        }),
      )
    }
    const limit = startPublication(resource, {
      ...initial.head,
      revision: { ...sixth, ordinal: Number.MAX_SAFE_INTEGER },
    })
    expect(saveEdit(limit, draft(limit), decisions(limit))).toEqual({
      kind: 'invalid-revision',
    })
  })

  it('rejects reuse of either token when two distinct revisions were accepted', () => {
    const state = edit(twoAudiences())
    expect(state.revisions.map(({ revision }) => revision)).toEqual([
      sixth,
      seventh,
    ])
    for (const token of [sixth.token, seventh.token]) {
      expectRejectedSave(
        state,
        draft(state, token),
        decisions(state),
        'invalid-revision',
      )
    }
  })
})

describe('grant-bound ordered delivery', () => {
  it('keeps Planning on six after its failure and adds one confirmation on retry', () => {
    const saved = edit(twoAudiences())
    const workshopSeven = succeed(saved, job(workshop))
    const failed = recordDelivery(workshopSeven, job(planning), 'failed', open)
    assert(failed.kind === 'failed')
    expect(failed).not.toHaveProperty('confirmed')
    expect(failed.state.confirmed).toEqual([
      job(workshop, sixth),
      job(planning, sixth),
      job(workshop),
    ])
    expect(viewPlacementStatus(failed.state, planning.placement)).toEqual([])

    const retried = succeed(failed.state, job(planning))
    expect(retried.confirmed).toEqual([
      job(workshop, sixth),
      job(planning, sixth),
      job(workshop),
      job(planning),
    ])
    expect(retried.edits).toEqual(saved.edits)
    expect(retried.edits).toHaveLength(1)
    expect(retried.intents).toHaveLength(4)
    const deliveredSnapshot = structuredClone(retried)
    expect(recordDelivery(retried, job(planning), 'successful', open)).toEqual({
      kind: 'already-delivered',
    })
    const restored = structuredClone(retried)
    expect(recordDelivery(restored, job(planning), 'successful', open)).toEqual(
      {
        kind: 'already-delivered',
      },
    )
    expect(recordDelivery(restored, job(planning), 'failed', open)).toEqual({
      kind: 'already-delivered',
    })
    expect(retried).toEqual(deliveredSnapshot)
    expect(restored).toEqual(deliveredSnapshot)
  })

  it('scopes status to the authorized active placement', () => {
    const initial = edit(twoAudiences())
    const state = fail(initial, job(planning))
    expect(
      viewPlacementStatus(
        state,
        planning.placement,
        authority(planning, 'view-status'),
      ),
    ).toEqual([
      { revision: sixth, status: 'successful' },
      { revision: seventh, status: 'failed' },
    ])
    expect(
      viewPlacementStatus(
        state,
        workshop.placement,
        authority(workshop, 'view-status'),
      ),
    ).toEqual([
      { revision: sixth, status: 'successful' },
      { revision: seventh, status: 'pending' },
    ])
    expect(
      viewPlacementStatus(
        state,
        planning.placement,
        authority(workshop, 'view-status'),
      ),
    ).toEqual([])
    expect(
      viewPlacementStatus(
        state,
        planning.placement,
        authority(planning, 'share'),
      ),
    ).toEqual([])
    expect(
      viewPlacementStatus(state, planning.placement, {
        ...authority(planning, 'view-status'),
        resource: otherResource,
      }),
    ).toEqual([])
    expect(
      viewPlacementStatus(
        unshare(state, planning),
        planning.placement,
        authority(planning, 'view-status'),
      ),
    ).toEqual([])
  })

  it('blocks later work behind the first outstanding revision only within its grant', () => {
    const saved = edit(edit(twoAudiences()), eighth.token)
    expect(
      recordDelivery(saved, job(planning, eighth), 'successful', open),
    ).toEqual({ kind: 'out-of-order' })
    const failed = fail(saved, job(planning))
    let state = succeed(succeed(failed, job(workshop)), job(workshop, eighth))
    expect(checkDelivery(state, job(planning, eighth), open)).toBe(
      'out-of-order',
    )
    state = succeed(succeed(state, job(planning)), job(planning, eighth))
    expect(state.confirmed).toEqual([
      job(workshop, sixth),
      job(planning, sixth),
      job(workshop),
      job(workshop, eighth),
      job(planning),
      job(planning, eighth),
    ])
    expect(state.edits.map(({ revision }) => revision)).toEqual([
      seventh,
      eighth,
    ])
  })

  it('uses the whole delivery key for eligibility and idempotence', () => {
    const state = edit(twoAudiences())
    const snapshot = structuredClone(state)
    for (const key of [
      { ...job(planning), resource: otherResource },
      { ...job(planning), resource: { ...resource, sharedDid: JET_DID } },
      { ...job(planning), grant: { ...planning.grant, grantId: 'another' } },
      { ...job(planning), grant: newPlanning.grant },
      {
        ...job(planning),
        placement: {
          ...planning.placement,
          spaceUri: workshop.placement.spaceUri,
        },
      },
      {
        ...job(planning),
        placement: {
          ...planning.placement,
          placementUri: workshop.placement.placementUri,
        },
      },
    ]) {
      expect(recordDelivery(state, key, 'successful', open)).toEqual({
        kind: 'discarded-stale',
      })
    }
    for (const revision of [
      { ...seventh, ordinal: 97 },
      { ...seventh, token: 'other' },
    ]) {
      expect(
        recordDelivery(state, job(planning, revision), 'successful', open),
      ).toEqual({ kind: 'unknown-intent' })
    }
    expect(state).toEqual(snapshot)
  })

  it('starts a share at the head in either share versus save order', () => {
    const initial = share(seed(), workshop)
    const earlyDraft = draft(initial)
    const sharedFirst = share(initial, planning)
    expect(saveEdit(sharedFirst, earlyDraft, decisions(initial))).toEqual({
      kind: 'review-required',
    })
    const editedAfterShare = edit(sharedFirst)
    const sharedAfterEdit = share(edit(initial), planning)

    expect(editedAfterShare.intents.map(({ key }) => key)).toEqual([
      job(workshop, sixth),
      job(planning, sixth),
      job(workshop),
      job(planning),
    ])
    expect(sharedAfterEdit.intents.map(({ key }) => key)).toEqual([
      job(workshop, sixth),
      job(workshop),
      job(planning),
    ])
    expect(succeed(sharedAfterEdit, job(planning)).confirmed).toEqual([
      job(planning),
    ])
    expect(editedAfterShare.audienceVersion).toBe(3)
    expect(sharedAfterEdit.audienceVersion).toBe(3)
  })

  it('serializes unshare and completion and discards late retries after re-add', () => {
    const edited = edit(twoAudiences())
    const state = fail(edited, job(planning))
    const completedFirst = unshare(succeed(state, job(planning)), planning)
    expect(completedFirst.confirmed).toEqual([
      job(workshop, sixth),
      job(planning, sixth),
      job(planning),
    ])
    expect(checkDelivery(completedFirst, job(planning), open)).toBe(
      'discarded-stale',
    )

    const removedFirst = unshare(state, planning)
    expect(
      recordDelivery(removedFirst, job(planning), 'successful', open),
    ).toEqual({
      kind: 'discarded-stale',
    })
    const readded = share(removedFirst, newPlanning)
    expect(readded.audienceVersion).toBe(5)
    expect(readded.audience).toEqual([workshop, newPlanning])
    expect(recordDelivery(readded, job(planning), 'successful', open)).toEqual({
      kind: 'discarded-stale',
    })
    expect(
      unsharePlacement(readded, planning, authority(planning, 'unshare')),
    ).toEqual({
      kind: 'stale-grant',
    })
    const delivered = succeed(succeed(readded, job(newPlanning)), job(workshop))
    expect(delivered.confirmed).toEqual([
      job(workshop, sixth),
      job(planning, sixth),
      job(newPlanning),
      job(workshop),
    ])
    expect(delivered.edits).toEqual(edited.edits)
  })

  it('honors archive and restore eligibility without restoring withdrawn grants', () => {
    const state = unshare(edit(twoAudiences()), planning)
    const snapshot = structuredClone(state)
    const frozen: (LifecycleDecision | undefined)[] = [
      undefined,
      archived,
      { ...open, resource: otherResource },
    ]
    for (const lifecycle of frozen) {
      expect(
        recordDelivery(state, job(workshop), 'successful', lifecycle),
      ).toEqual({ kind: 'frozen' })
    }
    expect(recordDelivery(state, job(planning), 'successful', open)).toEqual({
      kind: 'discarded-stale',
    })
    expect(state).toEqual(snapshot)
    const restored = succeed(state, job(workshop))
    expect(restored.audience).toEqual([workshop])
    expect(restored.confirmed).toEqual([
      job(workshop, sixth),
      job(planning, sixth),
      job(workshop),
    ])
  })

  it('requires scoped authority and a valid placement and fresh generation for each share', () => {
    const initial = share(seed(), planning)
    const snapshot = structuredClone(initial)
    const publish = authority(planning, 'share')
    for (const access of [
      undefined,
      authority(workshop, 'share'),
      authority(planning, 'unshare'),
      { ...publish, resource: otherResource },
    ]) {
      expect(sharePlacement(initial, planning, access, open)).toEqual({
        kind: 'denied',
      })
    }
    expect(unsharePlacement(initial, planning, publish)).toEqual({
      kind: 'denied',
    })
    expect(sharePlacement(initial, planning, publish, archived)).toEqual({
      kind: 'frozen',
    })
    expect(sharePlacement(initial, newPlanning, publish, open)).toEqual({
      kind: 'invalid-grant',
    })
    expect(initial).toEqual(snapshot)

    const removed = unshare(share(initial, workshop), planning)
    for (const invalid of [
      planning,
      { ...planning, grant: { grantId: 'different', generation: 1 } },
      ...[0, -1, 2.5, Number.MAX_SAFE_INTEGER + 1].map((generation) => ({
        ...planning,
        grant: { grantId: 'different', generation },
      })),
      {
        ...newPlanning,
        placement: { ...planning.placement, placementUri: 'malformed' },
      },
      {
        ...newPlanning,
        placement: {
          ...planning.placement,
          spaceUri: workshop.placement.spaceUri,
        },
      },
    ]) {
      expect(
        sharePlacement(removed, invalid, authority(invalid, 'share'), open),
      ).toEqual({ kind: 'invalid-grant' })
    }
    const changedId = {
      ...newPlanning,
      grant: { ...newPlanning.grant, grantId: 'planning-again' },
    }
    expect(share(removed, changedId).audience).toEqual([workshop, changedId])
  })

  it('does not change the audience when its version would overflow', () => {
    const state = {
      ...share(seed(), planning),
      audienceVersion: Number.MAX_SAFE_INTEGER,
    }
    const snapshot = structuredClone(state)
    expect(
      sharePlacement(state, workshop, authority(workshop, 'share'), open),
    ).toEqual({ kind: 'invalid-version' })
    expect(state).toEqual(snapshot)
    expect(
      unsharePlacement(state, planning, authority(planning, 'unshare')),
    ).toEqual({ kind: 'invalid-version' })
    expect(state).toEqual(snapshot)
  })
})
