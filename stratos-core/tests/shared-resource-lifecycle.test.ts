import { describe, expect, it } from 'vitest'
import {
  assessSuccession,
  changeRepositoryHost,
  forkResource,
  type ForkDestination,
  type ForkSource,
  type RepositoryHead,
  type SuccessionEvidence,
} from '../src/shared-resource/lifecycle/portability.js'
import {
  archiveResource,
  canAllocateResource,
  consumeAccessChange,
  deleteRepository,
  deleteResource,
  discloseRetention,
  lifecyclePolicy,
  recordCleanup,
  requestPersonalPrivacy,
  restoreArchive,
  restoreCapturedResource,
} from '../src/shared-resource/lifecycle/transitions.js'
import type {
  RepositoryDeletionDecision,
  ResourceLifecycle,
  RetentionPolicy,
  TombstoneSnapshot,
} from '../src/shared-resource/lifecycle/types.js'

function callWithoutMutation<Args extends unknown[], Result>(
  operation: (...args: Args) => Result,
  ...args: Args
): Result {
  const before = structuredClone(args)
  const result = operation(...args)
  expect(args).toEqual(before)
  return result
}

const spike = { sharedDid: 'did:web:bebop.example', resourceId: 'spike' }
const rei = { sharedDid: 'did:web:nerv.example', resourceId: 'rei' }
const other = { ...spike, resourceId: 'jet' }
const active: ResourceLifecycle = { resource: spike, status: 'active' }
const archived: ResourceLifecycle = { resource: spike, status: 'archived' }
const current: TombstoneSnapshot = { sharedDid: spike.sharedDid, deletions: [] }
const reiCurrent: TombstoneSnapshot = {
  sharedDid: rei.sharedDid,
  deletions: [],
}
const archivePermission = { resource: spike, action: 'manage-archive' } as const
const deletionPermission = {
  resource: spike,
  action: 'delete-resource',
} as const
const archivedPolicy = {
  serving: 'eligible',
  editing: 'frozen',
  publication: 'frozen',
}
const openPolicy = { serving: 'eligible', editing: 'open', publication: 'open' }
const closedPolicy = {
  serving: 'withheld',
  editing: 'frozen',
  publication: 'frozen',
}
const olderGrant = { grantId: 'crew', generation: 1 }
const newerGrant = { grantId: 'crew', generation: 2 }
const otherGrant = { grantId: 'nerv', generation: 1 }
const grantSnapshot = {
  resource: spike,
  audienceVersion: 2,
  grants: [newerGrant, otherGrant],
}
const spikePath = {
  resource: spike,
  subjectId: 'spike',
  spaceUri: 'bebop',
  entitlementId: 'crew-membership',
  grant: newerGrant,
}
const reiPath = {
  resource: spike,
  subjectId: 'rei',
  spaceUri: 'bebop',
  entitlementId: 'crew-membership',
  grant: newerGrant,
}
const departure = { kind: 'member-departed', withdrawnPath: spikePath } as const
const invalidPositiveIntegers = [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]

const resourceScope = { kind: 'resource', resource: spike } as const
const repoScope = { kind: 'repository', sharedDid: spike.sharedDid } as const
const retention: RetentionPolicy = {
  scope: resourceScope,
  version: 'reviewed-policy',
  obligations: ['retain bytes for another authorized reference'],
}
const repoRetention = { ...retention, scope: repoScope }
const disclosure = discloseRetention(resourceScope, retention)
const repoDisclosure = discloseRetention(repoScope, repoRetention)
const executed: RepositoryDeletionDecision = {
  kind: 'executed',
  decisionId: 'bebop-vote',
  sharedDid: spike.sharedDid,
  action: { kind: 'delete-repository' },
}
const pendingCleanup = {
  placements: 'pending',
  attachments: 'pending',
  backups: 'pending',
  foreign: 'pending',
} as const

describe('withdrawal, archive and privacy requests', () => {
  it('preserves the same entitlement and grant in another space on departure', () => {
    const otherSpace = { ...spikePath, spaceUri: 'nerv' }
    expect(
      callWithoutMutation(
        consumeAccessChange,
        spike,
        grantSnapshot,
        [spikePath, otherSpace],
        departure,
      ),
    ).toEqual({ grants: [newerGrant, otherGrant], paths: [otherSpace] })
  })

  it('withholds paths when one grant in a multi-grant snapshot has been revoked', () => {
    expect(
      callWithoutMutation(
        consumeAccessChange,
        spike,
        grantSnapshot,
        [spikePath],
        {
          kind: 'grant-revoked',
          resource: spike,
          grant: newerGrant,
        },
      ),
    ).toEqual({ grants: [], paths: [] })
  })

  it('keeps an active resource unchanged without archive authority or on a restore retry', () => {
    expect(
      callWithoutMutation(archiveResource, active, undefined, current),
    ).toEqual({
      kind: 'unchanged',
      state: active,
    })
    expect(
      callWithoutMutation(
        restoreArchive,
        active,
        archivePermission,
        current,
        grantSnapshot,
      ),
    ).toEqual({
      kind: 'unchanged',
      state: active,
    })
    expect(lifecyclePolicy(spike, active, current)).toEqual(openPolicy)
  })

  it('removes only the departing member path in that space and preserves current grants', () => {
    const spikeOtherPath = { ...spikePath, spaceUri: 'nerv', grant: otherGrant }
    const spikeDirect = { ...spikePath, entitlementId: 'direct' }
    const spikeOtherGroup = { ...spikePath, entitlementId: 'other-group' }
    expect(
      consumeAccessChange(
        spike,
        grantSnapshot,
        [spikePath, reiPath, spikeOtherPath, spikeDirect, spikeOtherGroup],
        departure,
      ),
    ).toEqual({
      grants: [newerGrant, otherGrant],
      paths: [reiPath, spikeOtherPath, spikeDirect, spikeOtherGroup],
    })
    expect(lifecyclePolicy(spike, active, current)).toEqual(openPolicy)
    expect(requestPersonalPrivacy(spike, 'spike')).toEqual({
      kind: 'personal-privacy-requested',
      resource: spike,
      subjectId: 'spike',
    })
    expect(active).toEqual({ resource: spike, status: 'active' })
    expect(current.deletions).toEqual([])
  })

  it('archives under scoped authority and restores with grant withdrawal still in effect', () => {
    expect(
      archiveResource(
        active,
        { ...archivePermission, resource: other },
        current,
      ),
    ).toEqual({
      kind: 'unchanged',
      state: active,
    })
    expect(archiveResource(active, archivePermission, current)).toEqual({
      kind: 'archived',
      state: archived,
    })
    expect(archiveResource(archived, archivePermission, current)).toEqual({
      kind: 'unchanged',
      state: archived,
    })
    expect(lifecyclePolicy(spike, archived, current)).toEqual(archivedPolicy)

    const revoked = {
      kind: 'grant-revoked',
      resource: spike,
      grant: olderGrant,
    } as const
    const paths = [
      spikePath,
      { ...spikePath, grant: olderGrant },
      { ...spikePath, resource: other },
    ]
    expect(consumeAccessChange(spike, grantSnapshot, paths, revoked)).toEqual({
      grants: [newerGrant, otherGrant],
      paths: [spikePath],
    })
    for (const snapshot of [
      undefined,
      { ...grantSnapshot, resource: other },
      { ...grantSnapshot, grants: [olderGrant] },
    ]) {
      expect(consumeAccessChange(spike, snapshot, paths, revoked)).toEqual({
        grants: [],
        paths: [],
      })
    }
    expect(
      consumeAccessChange(spike, grantSnapshot, paths, {
        ...revoked,
        resource: other,
        grant: newerGrant,
      }),
    ).toEqual({ grants: [newerGrant, otherGrant], paths: [spikePath] })

    expect(restoreArchive(archived, undefined, current, grantSnapshot)).toEqual(
      {
        kind: 'unchanged',
        state: archived,
      },
    )
    expect(
      restoreArchive(archived, archivePermission, current, undefined),
    ).toEqual({
      kind: 'unchanged',
      state: archived,
    })
    expect(
      restoreArchive(
        archived,
        { ...archivePermission, resource: other },
        current,
        grantSnapshot,
      ),
    ).toEqual({ kind: 'unchanged', state: archived })
    expect(
      restoreArchive(archived, archivePermission, current, {
        ...grantSnapshot,
        resource: other,
      }),
    ).toEqual({ kind: 'unchanged', state: archived })
    expect(
      restoreArchive(archived, archivePermission, current, grantSnapshot),
    ).toEqual({
      kind: 'restored',
      state: active,
    })
  })

  it.each(invalidPositiveIntegers)(
    'refuses malformed snapshot versions and grant generations %s',
    (value) => {
      const malformedGrant = { ...newerGrant, generation: value }
      const malformedPath = { ...spikePath, grant: malformedGrant }
      const badVersion = { ...grantSnapshot, audienceVersion: value }
      const badGrant = {
        ...grantSnapshot,
        grants: [malformedGrant, otherGrant],
      }
      expect(
        consumeAccessChange(spike, badVersion, [spikePath], departure),
      ).toEqual({ grants: [], paths: [] })
      expect(
        consumeAccessChange(spike, badGrant, [malformedPath], departure),
      ).toEqual({ grants: [], paths: [] })
      expect(
        consumeAccessChange(spike, grantSnapshot, [spikePath], {
          kind: 'grant-revoked',
          resource: spike,
          grant: malformedGrant,
        }),
      ).toEqual({ grants: [], paths: [] })
      expect(
        consumeAccessChange(spike, grantSnapshot, [spikePath], {
          ...departure,
          withdrawnPath: malformedPath,
        }),
      ).toEqual({ grants: [], paths: [] })
      for (const snapshot of [badVersion, badGrant]) {
        expect(
          restoreArchive(archived, archivePermission, current, snapshot),
        ).toEqual({
          kind: 'unchanged',
          state: archived,
        })
      }
    },
  )
})

const pinned = {
  resource: spike,
  revision: { token: 'spike-first', ordinal: 1 },
}
const latest = {
  resource: spike,
  revision: { token: 'spike-second', ordinal: 2 },
}
const confirmed = {
  ...pinned,
  grant: newerGrant,
  placement: {
    spaceUri: 'at:space/did:web:bebop.example/zone.stratos.space.feed/crew',
    placementUri:
      'at:space/did:web:bebop.example/zone.stratos.space.feed/crew/did:web:spike.example/app.bsky.feed.post/photo',
  },
}
const readable = {
  ...confirmed,
  attachmentIds: ['photo'],
  sourceAttributionVisible: true,
}
const source: ForkSource = {
  lifecycle: active,
  tombstones: current,
  selected: {
    pin: pinned,
    state: 'selected state',
    attachmentIds: ['photo', 'private', 'index'],
  },
  confirmed,
  readable,
  permission: { resource: spike, action: 'fork' },
}
const destination: ForkDestination = {
  resource: rei,
  firstToken: 'rei-first',
  reservation: { resource: rei, action: 'create-fork' },
  tombstones: reiCurrent,
}

describe('fork and continuity policy', () => {
  it('forks the pinned older revision with independent identity and only authorized attachments', () => {
    const fork = forkResource(source, destination, 'private')
    expect(fork).toEqual({
      kind: 'fork-created',
      pin: { resource: rei, revision: { token: 'rei-first', ordinal: 1 } },
      state: source.selected.state,
      attachmentIds: ['photo'],
      grants: [],
      privateProvenance: pinned,
    })
    const departed = consumeAccessChange(
      spike,
      grantSnapshot,
      [spikePath],
      departure,
    )
    expect(departed).toEqual({ grants: [newerGrant, otherGrant], paths: [] })
    expect(
      forkResource({ ...source, readable: undefined }, destination, 'private'),
    ).toEqual({
      kind: 'fork-refused',
    })
    const deletedSource = deleteResource(
      spike,
      deletionPermission,
      current,
      disclosure,
      retention,
    )
    expect(
      forkResource(
        { ...source, tombstones: deletedSource.current },
        destination,
        'private',
      ),
    ).toEqual({
      kind: 'fork-refused',
    })
    expect(
      lifecyclePolicy(rei, { resource: rei, status: 'active' }, reiCurrent),
    ).toEqual(openPolicy)
    expect(fork).toMatchObject({ privateProvenance: pinned, grants: [] })
    if (fork.kind !== 'fork-created') throw new Error('Expected fork')
    const forkKey = fork.pin.resource
    const withdrawal = {
      kind: 'grant-revoked',
      resource: spike,
      grant: newerGrant,
    } as const
    const afterWithdrawal = {
      ...grantSnapshot,
      audienceVersion: 3,
      grants: [otherGrant],
    }
    expect(
      consumeAccessChange(spike, afterWithdrawal, [spikePath], withdrawal),
    ).toEqual({
      grants: [otherGrant],
      paths: [],
    })
    const forkPath = { ...spikePath, resource: forkKey }
    const forkGrants = {
      resource: forkKey,
      audienceVersion: 1,
      grants: [newerGrant],
    }
    expect(
      consumeAccessChange(forkKey, forkGrants, [forkPath], withdrawal),
    ).toEqual({
      grants: [newerGrant],
      paths: [forkPath],
    })
    expect(
      lifecyclePolicy(
        forkKey,
        { resource: forkKey, status: 'active' },
        destination.tombstones,
      ),
    ).toEqual(openPolicy)
  })

  it('exposes source attribution only when chosen and visible', () => {
    expect(
      forkResource({ ...source, lifecycle: archived }, destination, 'public'),
    ).toMatchObject({
      publicAttribution: pinned,
      privateProvenance: pinned,
    })
    const privateFork = forkResource(
      {
        ...source,
        readable: { ...readable, sourceAttributionVisible: false },
      },
      destination,
      'public',
    )
    expect(privateFork).toMatchObject({
      kind: 'fork-created',
      privateProvenance: pinned,
    })
    expect(privateFork).not.toHaveProperty('publicAttribution')
  })

  it.each(invalidPositiveIntegers)(
    'refuses matching fork facts with malformed ordinal or grant generation %s',
    (value) => {
      const pin = {
        ...pinned,
        revision: { ...pinned.revision, ordinal: value },
      }
      expect(
        forkResource(
          {
            ...source,
            selected: { ...source.selected, pin },
            confirmed: { ...confirmed, ...pin },
            readable: { ...readable, ...pin },
          },
          destination,
          'private',
        ),
      ).toEqual({ kind: 'fork-refused' })
      const grant = { ...newerGrant, generation: value }
      expect(
        forkResource(
          {
            ...source,
            confirmed: { ...confirmed, grant },
            readable: { ...readable, grant },
          },
          destination,
          'private',
        ),
      ).toEqual({ kind: 'fork-refused' })
    },
  )

  it('refuses matching fork facts with an invalid or cross-space placement', () => {
    for (const placement of [
      { ...confirmed.placement, placementUri: confirmed.placement.spaceUri },
      {
        ...confirmed.placement,
        spaceUri:
          'at:space/did:web:bebop.example/zone.stratos.space.feed/other',
      },
    ]) {
      expect(
        forkResource(
          {
            ...source,
            confirmed: { ...confirmed, placement },
            readable: { ...readable, placement },
          },
          destination,
          'private',
        ),
      ).toEqual({ kind: 'fork-refused' })
    }
  })
  it('refuses a fork without matching publication, read access and destination authority', () => {
    for (const invalidSource of [
      { ...source, confirmed: undefined },
      { ...source, confirmed: { ...confirmed, revision: latest.revision } },
      {
        ...source,
        confirmed: {
          ...confirmed,
          revision: { ...pinned.revision, token: latest.revision.token },
        },
      },
      {
        ...source,
        confirmed: {
          ...confirmed,
          revision: { ...pinned.revision, ordinal: 2 },
        },
      },
      { ...source, readable: { ...readable, resource: other } },
      { ...source, readable: { ...readable, grant: olderGrant } },
      { ...source, readable: { ...readable, grant: otherGrant } },
      {
        ...source,
        readable: {
          ...readable,
          grant: { ...newerGrant, grantId: otherGrant.grantId },
        },
      },
      {
        ...source,
        readable: {
          ...readable,
          placement: { ...readable.placement, spaceUri: 'nerv' },
        },
      },
      {
        ...source,
        readable: {
          ...readable,
          placement: { ...readable.placement, placementUri: 'other-record' },
        },
      },
      { ...source, permission: undefined },
      { ...source, permission: { action: 'fork', resource: other } as const },
    ]) {
      expect(
        callWithoutMutation(
          forkResource,
          invalidSource,
          destination,
          'private',
        ),
      ).toEqual({
        kind: 'fork-refused',
      })
    }
    const reiScope = { kind: 'resource', resource: rei } as const
    const reiRetention = { ...retention, scope: reiScope }
    const deletedRei = deleteResource(
      rei,
      { ...deletionPermission, resource: rei },
      reiCurrent,
      discloseRetention(reiScope, reiRetention),
      reiRetention,
    )
    for (const invalidDestination of [
      { ...destination, reservation: undefined },
      {
        ...destination,
        reservation: { action: 'create-fork', resource: other } as const,
      },
      {
        ...destination,
        resource: spike,
        reservation: { resource: spike, action: 'create-fork' } as const,
        tombstones: current,
      },
      { ...destination, tombstones: deletedRei.current },
    ]) {
      expect(
        callWithoutMutation(
          forkResource,
          source,
          invalidDestination,
          'private',
        ),
      ).toEqual({
        kind: 'fork-refused',
      })
    }
  })

  it('changes the writable host only after fencing the current head and preserves all pins', () => {
    const head: RepositoryHead = {
      sharedDid: spike.sharedDid,
      writableHost: 'host-one.example',
      generation: 1,
      pins: [pinned, latest],
    }
    const handover = {
      kind: 'source-fenced-destination-ready',
      sharedDid: spike.sharedDid,
      sourceHost: head.writableHost,
      sourceGeneration: 1,
      destinationHost: 'host-two.example',
    } as const
    for (const invalid of [
      undefined,
      { ...handover, sharedDid: rei.sharedDid },
      { ...handover, sourceHost: 'wrong-host.example' },
      { ...handover, sourceGeneration: 2 },
      { ...handover, destinationHost: head.writableHost },
    ]) {
      expect(changeRepositoryHost(head, invalid)).toEqual({
        kind: 'host-unchanged',
        head,
      })
    }
    const moved = changeRepositoryHost(head, handover)
    expect(moved).toEqual({
      kind: 'host-changed',
      head: { ...head, writableHost: 'host-two.example', generation: 2 },
    })
    expect(changeRepositoryHost(moved.head, handover)).toEqual({
      kind: 'host-unchanged',
      head: moved.head,
    })
    const limit = { ...head, generation: Number.MAX_SAFE_INTEGER }
    expect(
      changeRepositoryHost(limit, {
        ...handover,
        sourceGeneration: limit.generation,
      }),
    ).toEqual({
      kind: 'host-unchanged',
      head: limit,
    })
  })

  it('keeps a different DID gated and preserves the original pin even with complete evidence', () => {
    const scope = { original: pinned, destination: rei }
    const sourceAcceptance = {
      kind: 'executed',
      sharedDid: spike.sharedDid,
      action: { ...scope, kind: 'accept-source-succession' },
    } as const
    const destinationAcceptance = {
      kind: 'executed',
      sharedDid: rei.sharedDid,
      action: { ...scope, kind: 'accept-destination-succession' },
    } as const
    const allEvidence: SuccessionEvidence = {
      sourceAcceptance,
      destinationAcceptance,
      grantReview: scope,
      verifiedPrivateContinuity: scope,
    }
    expect(assessSuccession(pinned, spike, {})).toEqual({
      kind: 'same-did',
      original: pinned,
      missing: [],
    })
    expect(assessSuccession(pinned, rei, {})).toEqual({
      kind: 'succession-gated',
      original: pinned,
      missing: [
        'source-acceptance',
        'destination-acceptance',
        'grant-review',
        'verified-private-continuity',
      ],
    })
    const invalidEvidence: SuccessionEvidence = {
      sourceAcceptance: {
        ...sourceAcceptance,
        action: { ...sourceAcceptance.action, original: latest },
      },
      destinationAcceptance: {
        ...destinationAcceptance,
        sharedDid: spike.sharedDid,
      },
      grantReview: { ...scope, original: latest },
      verifiedPrivateContinuity: { ...scope, destination: other },
    }
    expect(assessSuccession(pinned, rei, invalidEvidence)).toEqual(
      assessSuccession(pinned, rei, {}),
    )
    expect(assessSuccession(pinned, rei, allEvidence)).toEqual({
      kind: 'succession-gated',
      original: pinned,
      missing: [],
    })
    for (const [override, missing] of [
      [
        { sourceAcceptance: { ...sourceAcceptance, kind: 'approved' } },
        'source-acceptance',
      ],
      [
        {
          sourceAcceptance: {
            ...sourceAcceptance,
            action: destinationAcceptance.action,
          },
        },
        'source-acceptance',
      ],
      [
        {
          destinationAcceptance: { ...destinationAcceptance, kind: 'approved' },
        },
        'destination-acceptance',
      ],
      [
        {
          destinationAcceptance: {
            ...destinationAcceptance,
            action: sourceAcceptance.action,
          },
        },
        'destination-acceptance',
      ],
    ] as const) {
      expect(
        assessSuccession(pinned, rei, {
          ...allEvidence,
          ...override,
        } as unknown as SuccessionEvidence),
      ).toEqual({
        kind: 'succession-gated',
        original: pinned,
        missing: [missing],
      })
    }
  })
})

describe('permanent deletion and backup restoration', () => {
  it('requires deletion permission for the exact repository and resource pair', () => {
    const permission = {
      ...deletionPermission,
      resource: { ...spike, sharedDid: rei.sharedDid },
    }
    expect(
      callWithoutMutation(
        deleteResource,
        spike,
        permission,
        current,
        disclosure,
        retention,
      ),
    ).toEqual({ kind: 'unchanged', current })
    expect(lifecyclePolicy(spike, active, current)).toEqual(openPolicy)
  })

  it('requires every current retention obligation to match the reviewed list', () => {
    const extraObligation = 'retain placement for an outstanding obligation'
    const policies = [
      {
        ...retention,
        obligations: [...retention.obligations, extraObligation],
      },
      {
        ...retention,
        obligations: [...retention.obligations, 'changed obligation'],
      },
    ]
    const reviewedPolicies = [
      disclosure,
      discloseRetention(resourceScope, policies[0]),
    ]
    for (const [index, policy] of policies.entries()) {
      expect(
        callWithoutMutation(
          deleteResource,
          spike,
          deletionPermission,
          current,
          reviewedPolicies[index],
          policy,
        ),
      ).toEqual({ kind: 'unchanged', current })
    }
    expect(lifecyclePolicy(spike, active, current)).toEqual(openPolicy)
  })

  it('distinguishes repository retention from foreign repositories and decorated resource scopes', () => {
    const foreignPolicy = {
      ...repoRetention,
      scope: { ...repoScope, sharedDid: rei.sharedDid },
    }
    const decoratedResourceScope = {
      ...resourceScope,
      sharedDid: spike.sharedDid,
    }
    const resourcePolicy = { ...retention, scope: decoratedResourceScope }
    for (const policy of [foreignPolicy, resourcePolicy]) {
      expect(callWithoutMutation(discloseRetention, repoScope, policy)).toEqual(
        {
          kind: 'retention-unavailable',
        },
      )
      expect(
        callWithoutMutation(
          deleteRepository,
          spike.sharedDid,
          executed,
          current,
          repoDisclosure,
          policy,
        ),
      ).toEqual({ kind: 'unchanged', current })
    }
    expect(lifecyclePolicy(spike, active, current)).toEqual(openPolicy)
  })

  it('requires the current snapshot for the repository being deleted', () => {
    for (const snapshot of [undefined, reiCurrent]) {
      expect(
        callWithoutMutation(
          deleteRepository,
          spike.sharedDid,
          executed,
          snapshot,
          repoDisclosure,
          repoRetention,
        ),
      ).toEqual({ kind: 'unchanged', current: snapshot })
    }
    expect(
      lifecyclePolicy(rei, { resource: rei, status: 'active' }, reiCurrent),
    ).toEqual(openPolicy)
    expect(lifecyclePolicy(spike, active, current)).toEqual(openPolicy)
  })

  it('keeps repository tombstones scoped by kind and DID even with other entries present', () => {
    const resourceTombstone = {
      kind: 'resource',
      resource: other,
      sharedDid: spike.sharedDid,
    } as const
    const resourceRecord = {
      tombstone: resourceTombstone,
      cleanup: pendingCleanup,
    } as const
    const foreignRecord = {
      tombstone: {
        ...repoScope,
        sharedDid: rei.sharedDid,
        decisionId: 'nerv-vote',
      },
      cleanup: pendingCleanup,
    } as const
    const localRecord = {
      tombstone: { ...repoScope, decisionId: executed.decisionId },
      cleanup: pendingCleanup,
    } as const
    const snapshot = { ...current, deletions: [resourceRecord, foreignRecord] }

    expect(
      callWithoutMutation(lifecyclePolicy, spike, active, snapshot),
    ).toEqual(openPolicy)
    expect(
      callWithoutMutation(
        lifecyclePolicy,
        other,
        { resource: other, status: 'active' },
        snapshot,
      ),
    ).toEqual(closedPolicy)
    expect(
      callWithoutMutation(
        deleteRepository,
        spike.sharedDid,
        executed,
        snapshot,
        repoDisclosure,
        repoRetention,
      ),
    ).toEqual({
      kind: 'deletion-accepted',
      current: {
        ...snapshot,
        deletions: [resourceRecord, foreignRecord, localRecord],
      },
      record: localRecord,
    })
  })

  it('requires a current disclosure and a resource-scoped deletion permission', () => {
    expect(disclosure).toEqual({
      kind: 'retention-disclosed',
      policy: retention,
    })
    expect(discloseRetention(resourceScope, undefined)).toEqual({
      kind: 'retention-unavailable',
    })
    expect(discloseRetention(resourceScope, repoRetention)).toEqual({
      kind: 'retention-unavailable',
    })
    for (const [permission, reviewed, policy] of [
      [undefined, disclosure, retention],
      [{ ...deletionPermission, resource: other }, disclosure, retention],
      [deletionPermission, undefined, retention],
      [deletionPermission, repoDisclosure, retention],
      [deletionPermission, disclosure, undefined],
      [deletionPermission, disclosure, repoRetention],
      [deletionPermission, disclosure, { ...retention, version: 'changed' }],
      [deletionPermission, disclosure, { ...retention, obligations: [] }],
      [
        deletionPermission,
        disclosure,
        { ...retention, obligations: ['different obligation'] },
      ],
    ] as const) {
      expect(
        deleteResource(spike, permission, current, reviewed, policy),
      ).toEqual({
        kind: 'unchanged',
        current,
      })
    }
  })

  it('denies the deleted key while reporting pending, failed and retained cleanup separately', () => {
    const result = deleteResource(
      spike,
      deletionPermission,
      current,
      disclosure,
      retention,
    )
    expect(result.kind).toBe('deletion-accepted')
    if (result.kind !== 'deletion-accepted')
      throw new Error('Expected resource deletion')
    expect(result.record).toEqual({
      tombstone: resourceScope,
      cleanup: pendingCleanup,
    })
    expect(lifecyclePolicy(spike, active, result.current)).toEqual(closedPolicy)
    expect(
      lifecyclePolicy(
        other,
        { resource: other, status: 'active' },
        result.current,
      ),
    ).toEqual(openPolicy)
    const cleanup = {
      placements: 'complete',
      attachments: 'retained',
      backups: 'pending',
      foreign: 'failed',
    } as const
    const updated = recordCleanup(result.current, repoScope, cleanup)
    expect(updated).toBe(result.current)
    const reported = recordCleanup(result.current, resourceScope, cleanup)
    expect(reported.deletions).toEqual([{ tombstone: resourceScope, cleanup }])
    expect(lifecyclePolicy(spike, archived, reported)).toEqual(closedPolicy)
    expect(
      deleteResource(
        spike,
        deletionPermission,
        reported,
        disclosure,
        retention,
      ),
    ).toEqual({
      kind: 'unchanged',
      current: reported,
    })

    const secondScope = { kind: 'resource', resource: other } as const
    const secondPolicy = { ...retention, scope: secondScope }
    const secondDeletion = deleteResource(
      other,
      { ...deletionPermission, resource: other },
      result.current,
      discloseRetention(secondScope, secondPolicy),
      secondPolicy,
    )
    expect(secondDeletion.kind).toBe('deletion-accepted')
    if (secondDeletion.kind !== 'deletion-accepted')
      throw new Error('Expected second deletion')
    const reportSecond = recordCleanup(
      secondDeletion.current,
      secondScope,
      cleanup,
    )
    expect(reportSecond.deletions).toEqual([
      { tombstone: resourceScope, cleanup: pendingCleanup },
      { tombstone: secondScope, cleanup },
    ])
    expect(lifecyclePolicy(spike, archived, reportSecond)).toEqual(closedPolicy)
  })

  it('consumes an executed repository action once and denies every key in that repository', () => {
    for (const decision of [
      undefined,
      { ...executed, kind: 'proposed' },
      { ...executed, kind: 'approved' },
      { ...executed, sharedDid: rei.sharedDid },
      { ...executed, action: { kind: 'remove-keeper' } },
    ]) {
      expect(
        deleteRepository(
          spike.sharedDid,
          decision as RepositoryDeletionDecision | undefined,
          current,
          repoDisclosure,
          repoRetention,
        ),
      ).toEqual({
        kind: 'unchanged',
        current,
      })
    }
    expect(
      deleteRepository(
        spike.sharedDid,
        executed,
        current,
        disclosure,
        repoRetention,
      ),
    ).toEqual({
      kind: 'unchanged',
      current,
    })
    const result = deleteRepository(
      spike.sharedDid,
      executed,
      current,
      repoDisclosure,
      repoRetention,
    )
    expect(result.kind).toBe('deletion-accepted')
    if (result.kind !== 'deletion-accepted')
      throw new Error('Expected repository deletion')
    expect(result.record).toEqual({
      tombstone: { ...repoScope, decisionId: executed.decisionId },
      cleanup: pendingCleanup,
    })
    for (const resource of [spike, other]) {
      expect(
        lifecyclePolicy(
          resource,
          { resource, status: 'active' },
          result.current,
        ),
      ).toEqual(closedPolicy)
    }
    expect(
      lifecyclePolicy(rei, { resource: rei, status: 'active' }, reiCurrent),
    ).toEqual(openPolicy)
    expect(
      deleteRepository(
        spike.sharedDid,
        executed,
        result.current,
        repoDisclosure,
        repoRetention,
      ),
    ).toEqual({
      kind: 'unchanged',
      current: result.current,
    })
  })

  it('requires current tombstones for old captures and prevents allocation or archive restoration', () => {
    expect(lifecyclePolicy(spike, active, undefined)).toEqual(closedPolicy)
    expect(lifecyclePolicy(spike, undefined, current)).toEqual(closedPolicy)
    expect(lifecyclePolicy(other, active, current)).toEqual(closedPolicy)
    expect(lifecyclePolicy(spike, active, reiCurrent)).toEqual(closedPolicy)
    expect(
      restoreCapturedResource(archived, undefined, archived),
    ).toBeUndefined()
    expect(restoreCapturedResource(archived, current, archived)).toBe(archived)
    expect(restoreCapturedResource(active, current, undefined)).toBeUndefined()
    expect(
      restoreCapturedResource(active, current, {
        ...archived,
        resource: other,
      }),
    ).toBeUndefined()
    const restored = restoreCapturedResource(active, current, archived)
    expect(restored).toBe(archived)
    expect(lifecyclePolicy(spike, restored, current)).toEqual(archivedPolicy)
    const result = deleteResource(
      spike,
      deletionPermission,
      current,
      disclosure,
      retention,
    )
    expect(result.kind).toBe('deletion-accepted')
    expect(
      restoreCapturedResource(archived, result.current, archived),
    ).toBeUndefined()
    expect(canAllocateResource(spike, result.current)).toBe(false)
    expect(canAllocateResource(spike, undefined)).toBe(false)
    expect(canAllocateResource(other, result.current)).toBe(true)
    expect(
      restoreArchive(
        archived,
        archivePermission,
        result.current,
        grantSnapshot,
      ),
    ).toEqual({
      kind: 'unchanged',
      state: archived,
    })
  })
})
