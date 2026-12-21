import { describe, expect, it, vi } from 'vitest'
import {
  createAuditFact,
  InvalidAuditFactError,
  viewAudit,
  type AuditFact,
  type AuditInput,
  type AuditReadScope,
} from '../src/shared-resource/applications/audit.js'
import {
  allowsDelegatedAction,
  type CurrentAuthorityScope,
  type DelegatedActionRequest,
  type DelegationGrant,
  type OrganizationAdoption,
} from '../src/shared-resource/applications/authority.js'

const representedDid = 'did:web:nerv.example'
const issuerDid = 'did:web:misato.example'
const organizationDid = 'did:web:gehirn.example'
const appId = 'https://magi.example/client.json'
const resource = { sharedDid: representedDid, resourceId: 'dummy-plug' }
const grant = { grantId: 'tokyo-3', generation: 2 }
const spaceUri = 'at:space/did:web:nerv.example/zone.stratos.space.feed/tokyo3'
const secondSpace =
  'at:space/did:web:nerv.example/zone.stratos.space.feed/matsushiro'
const hiddenSpace =
  'at:space/did:web:nerv.example/zone.stratos.space.feed/geofront'
const NOW_MS = 1_795_944_000_000
const validity = {
  startsAtMs: NOW_MS - 1000,
  expiresAtMs: NOW_MS + 1000,
  revoked: false,
}
const actor = { kind: 'application', appId } as const
const scope = {
  representedDid,
  resource,
  collection: 'app.bsky.feed.post',
  action: 'publish',
  spaceUris: [spaceUri, secondSpace],
} as const
const delegation: DelegationGrant = {
  ...validity,
  grant,
  issuerDid,
  appId,
  integrationId: 'magi',
  scope,
}
const request: DelegatedActionRequest = {
  ...scope,
  actor,
  issuerDid,
  grant,
  nowMs: NOW_MS,
  spaceUris: [spaceUri],
}
const personal = { kind: 'personal' } as const
const adoption: OrganizationAdoption = {
  ...validity,
  kind: 'adopted',
  integrationId: 'magi',
  organizationDid,
  appId,
  grant,
}

function expectEmptyAuditView(
  facts: readonly AuditFact[],
  scopes: readonly AuditReadScope[],
): void {
  const before = structuredClone({ facts, scopes })
  expect(viewAudit(facts, scopes)).toEqual([])
  expect({ facts, scopes }).toStrictEqual(before)
}

describe('delegated application authority', () => {
  it('allows Magi to publish for the represented Nerv DID under Misato’s current authority', () => {
    const readAuthority = vi.fn(() => true)
    expect(
      allowsDelegatedAction(request, delegation, personal, readAuthority),
    ).toBe(true)
    expect(readAuthority).toHaveBeenCalledExactlyOnceWith({
      authority: personal,
      appId,
      issuerDid,
      integrationId: 'magi',
      representedDid,
      resource,
      collection: scope.collection,
      action: 'publish',
      grant,
      spaceUri,
      nowMs: NOW_MS,
    })
  })

  const requestChanges: [string, Partial<DelegatedActionRequest>][] = [
    ['actor kind', { actor: { kind: 'service', did: issuerDid } }],
    [
      'application ID',
      { actor: { kind: 'application', appId: 'https://dummy.example' } },
    ],
    ['grant ID', { grant: { ...grant, grantId: 'new-tokyo-3' } }],
    ['grant generation', { grant: { ...grant, generation: 1 } }],
    ['issuer', { issuerDid: organizationDid }],
    ['represented DID', { representedDid: organizationDid }],
    ['resource DID', { resource: { ...resource, sharedDid: organizationDid } }],
    ['resource ID', { resource: { ...resource, resourceId: 'entry-plug' } }],
    ['collection', { collection: 'app.bsky.feed.like' }],
    ['another allowed action', { action: 'edit' }],
    ['unallowed space', { spaceUris: [hiddenSpace] }],
    ['mixed spaces', { spaceUris: [spaceUri, hiddenSpace] }],
    ['no spaces', { spaceUris: [] }],
    ['exact expiry', { nowMs: validity.expiresAtMs }],
    ['past expiry', { nowMs: validity.expiresAtMs + 1 }],
    ['before validity', { nowMs: validity.startsAtMs - 1 }],
    ['fractional time', { nowMs: NOW_MS + 0.5 }],
    ['unsafe time', { nowMs: Number.MAX_SAFE_INTEGER + 1 }],
  ]

  it.each(requestChanges)('denies a change to %s', (_, change) => {
    const readAuthority = vi.fn(() => true)
    const input = { ...request, ...change }
    const before = structuredClone({ input, delegation, personal })
    expect(
      allowsDelegatedAction(input, delegation, personal, readAuthority),
    ).toBe(false)
    expect(readAuthority).not.toHaveBeenCalled()
    expect({ input, delegation, personal }).toStrictEqual(before)
  })

  it('denies sparse requests before looking up current authority', () => {
    const readAuthority = vi.fn(() => false)
    const sparse = Array<string>(1)
    const partiallySparse = Array<string>(2)
    partiallySparse[0] = spaceUri
    for (const spaceUris of [sparse, partiallySparse]) {
      expect(
        allowsDelegatedAction(
          { ...request, spaceUris },
          delegation,
          personal,
          readAuthority,
        ),
      ).toBe(false)
    }
    expect(readAuthority).not.toHaveBeenCalled()
  })

  it('denies non-string space entries before looking up current authority', () => {
    const readAuthority = vi.fn(() => false)
    const spaceUris = [spaceUri, 7] as unknown as string[]
    expect(
      allowsDelegatedAction(
        { ...request, spaceUris },
        delegation,
        personal,
        readAuthority,
      ),
    ).toBe(false)
    expect(readAuthority).not.toHaveBeenCalled()
  })

  it('denies a requested space supplied by an inherited index', () => {
    const spaceUris = Array<string>(1)
    const prototype = Object.create(Array.prototype, {
      0: { value: spaceUri },
    }) as object
    Object.setPrototypeOf(spaceUris, prototype)
    const input = { ...request, spaceUris }
    const before = structuredClone({ input, delegation, personal })
    const readAuthority = vi.fn(() => true)
    expect(
      allowsDelegatedAction(input, delegation, personal, readAuthority),
    ).toBe(false)
    expect(readAuthority).not.toHaveBeenCalled()
    expect(structuredClone({ input, delegation, personal })).toStrictEqual(
      before,
    )
    expect(Object.getPrototypeOf(spaceUris)).toBe(prototype)
    expect(Object.hasOwn(spaceUris, 0)).toBe(false)
    expect(spaceUris[0]).toBe(spaceUri)
  })

  it('denies an undefined request entry even when the grant allowlist has a hole', () => {
    const input = { ...request, spaceUris: [undefined] as unknown as string[] }
    const sparseGrant = {
      ...delegation,
      scope: { ...scope, spaceUris: Array<string>(1) },
    }
    const before = structuredClone({ input, sparseGrant, personal })
    const readAuthority = vi.fn(() => true)
    expect(
      allowsDelegatedAction(input, sparseGrant, personal, readAuthority),
    ).toBe(false)
    expect(readAuthority).not.toHaveBeenCalled()
    expect({ input, sparseGrant, personal }).toStrictEqual(before)
  })

  it('denies a non-string request entry even when present in a malformed allowlist', () => {
    const spaceUris = [undefined] as unknown as string[]
    const input = { ...request, spaceUris }
    const malformedGrant = { ...delegation, scope: { ...scope, spaceUris } }
    const before = structuredClone({ input, malformedGrant, personal })
    const readAuthority = vi.fn(() => true)
    expect(
      allowsDelegatedAction(input, malformedGrant, personal, readAuthority),
    ).toBe(false)
    expect(readAuthority).not.toHaveBeenCalled()
    expect({ input, malformedGrant, personal }).toStrictEqual(before)
  })

  it('denies a grant whose allowed space exists only at an inherited index', () => {
    const spaceUris = Array<string>(1)
    const prototype = Object.create(Array.prototype, {
      0: { value: spaceUri },
    }) as object
    Object.setPrototypeOf(spaceUris, prototype)
    const inheritedGrant = { ...delegation, scope: { ...scope, spaceUris } }
    const before = structuredClone({ request, inheritedGrant, personal })
    const readAuthority = vi.fn(() => true)
    expect(
      allowsDelegatedAction(request, inheritedGrant, personal, readAuthority),
    ).toBe(false)
    expect(readAuthority).not.toHaveBeenCalled()
    expect(
      structuredClone({ request, inheritedGrant, personal }),
    ).toStrictEqual(before)
    expect(Object.getPrototypeOf(spaceUris)).toBe(prototype)
    expect(Object.hasOwn(spaceUris, 0)).toBe(false)
    expect(spaceUris[0]).toBe(spaceUri)
  })

  it('denies a service actor carrying a matching app ID', () => {
    const service = { kind: 'service', did: issuerDid, appId } as const
    const input = { ...request, actor: service }
    const before = structuredClone({ input, delegation, personal })
    const readAuthority = vi.fn(() => true)
    expect(
      allowsDelegatedAction(input, delegation, personal, readAuthority),
    ).toBe(false)
    expect(readAuthority).not.toHaveBeenCalled()
    expect({ input, delegation, personal }).toStrictEqual(before)
  })

  it.each([
    'share',
    'keeper-approval',
    'bootstrap-approval',
    'recovery-approval',
  ])('denies %s even when presented as a grant action', (action) => {
    const invalidScope = { ...scope, action } as DelegationGrant['scope']
    expect(
      allowsDelegatedAction(
        { ...request, action },
        { ...delegation, scope: invalidScope },
        personal,
        () => true,
      ),
    ).toBe(false)
  })

  it.each([
    'action',
    'representedDid',
    'resource',
    'collection',
    'spaceUris',
  ] as const)('denies a grant with no %s scope', (dimension) => {
    const incomplete = { ...delegation.scope }
    delete incomplete[dimension]
    expect(
      allowsDelegatedAction(
        request,
        { ...delegation, scope: incomplete },
        personal,
        () => true,
      ),
    ).toBe(false)
  })

  it('allows an explicitly granted edit at the inclusive start time', () => {
    const editGrant = {
      ...delegation,
      scope: { ...scope, action: 'edit' as const },
    }
    expect(
      allowsDelegatedAction(
        { ...request, action: 'edit', nowMs: validity.startsAtMs },
        editGrant,
        personal,
        () => true,
      ),
    ).toBe(true)
  })

  it('requires current authority in each allowed space', () => {
    const multiple = { ...request, spaceUris: [spaceUri, secondSpace] }
    expect(
      allowsDelegatedAction(multiple, delegation, personal, () => true),
    ).toBe(true)
    expect(
      allowsDelegatedAction(
        multiple,
        delegation,
        personal,
        (current) => current.spaceUri === spaceUri,
      ),
    ).toBe(false)
  })

  it('denies missing, revoked, or invalid delegation and missing integration facts', () => {
    const { scope: _scope, ...unscoped } = delegation
    for (const invalid of [
      undefined,
      unscoped,
      { ...delegation, revoked: true },
      { ...delegation, startsAtMs: validity.startsAtMs + 0.5 },
      { ...delegation, expiresAtMs: validity.expiresAtMs + 0.5 },
    ]) {
      expect(
        allowsDelegatedAction(request, invalid, personal, () => true),
      ).toBe(false)
    }
    expect(
      allowsDelegatedAction(request, delegation, undefined, () => true),
    ).toBe(false)
  })

  it('denies unusable grant generations even when the grant references match', () => {
    for (const generation of [0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      const invalidGrant = { ...grant, generation }
      expect(
        allowsDelegatedAction(
          { ...request, grant: invalidGrant },
          { ...delegation, grant: invalidGrant },
          personal,
          () => true,
        ),
      ).toBe(false)
    }
  })

  it('binds the resource to the represented repository even when both match the grant', () => {
    const otherResource = { ...resource, sharedDid: organizationDid }
    expect(
      allowsDelegatedAction(
        { ...request, resource: otherResource },
        { ...delegation, scope: { ...scope, resource: otherResource } },
        personal,
        () => true,
      ),
    ).toBe(false)
  })

  it('denies missing current authority and ends personal authority on departure', () => {
    expect(
      allowsDelegatedAction(request, delegation, personal, () => undefined),
    ).toBe(false)
    expect(
      allowsDelegatedAction(request, delegation, personal, () => false),
    ).toBe(false)
  })

  it('uses current organizational authority after explicit adoption before departure', () => {
    const readAuthority = (current: CurrentAuthorityScope): boolean =>
      current.authority.kind === 'adopted' &&
      current.authority.organizationDid === organizationDid
    expect(
      allowsDelegatedAction(request, delegation, personal, readAuthority),
    ).toBe(false)
    expect(
      allowsDelegatedAction(request, delegation, adoption, readAuthority),
    ).toBe(true)
    expect(
      allowsDelegatedAction(
        { ...request, spaceUris: [hiddenSpace] },
        delegation,
        adoption,
        readAuthority,
      ),
    ).toBe(false)
    expect(
      allowsDelegatedAction(
        request,
        { ...delegation, revoked: true },
        adoption,
        readAuthority,
      ),
    ).toBe(false)
    expect(
      allowsDelegatedAction(
        request,
        delegation,
        adoption,
        (current) => current.authority.kind === 'personal',
      ),
    ).toBe(false)
  })

  const adoptionChanges: [string, Partial<OrganizationAdoption>][] = [
    ['integration', { integrationId: 'dummy-magi' }],
    ['app', { appId: 'https://dummy.example' }],
    ['grant ID', { grant: { ...grant, grantId: 'matsushiro' } }],
    ['grant generation', { grant: { ...grant, generation: 1 } }],
    ['future start', { startsAtMs: NOW_MS + 1 }],
    ['exact expiry', { expiresAtMs: NOW_MS }],
    ['revocation', { revoked: true }],
  ]

  it.each(adoptionChanges)('denies adoption with %s', (_, change) => {
    const readAuthority = vi.fn(() => true)
    const integration = { ...adoption, ...change }
    const before = structuredClone({ request, delegation, integration })
    expect(
      allowsDelegatedAction(request, delegation, integration, readAuthority),
    ).toBe(false)
    expect(readAuthority).not.toHaveBeenCalled()
    expect({ request, delegation, integration }).toStrictEqual(before)
  })
})

describe('scoped application audit', () => {
  const operationId = 'operation-eva-01'
  const revision = { token: 'eva-01', ordinal: 1 }
  const human = {
    kind: 'human',
    did: issuerDid,
    subjectId: 'private-subject-evidence',
  } as const
  const service = { kind: 'service', did: 'did:web:rei.example' } as const
  const context = { representedDid, operationId }
  const editInput = {
    ...context,
    actor,
    issuerDid,
    operation: 'edit',
    resource,
    revision,
  } satisfies AuditInput
  const publication: AuditInput = {
    ...context,
    actor,
    issuerDid,
    operation: 'publication',
    resource,
    revision,
    grant,
    placement: {
      spaceUri,
      placementUri: `${spaceUri}/${representedDid}/app.bsky.feed.post/eva01`,
    },
    attempt: 1,
    result: 'failed',
  }
  const { issuerDid: _issuerDid, ...publicationFields } = publication
  const retryInput = {
    ...publicationFields,
    actor: service,
    attempt: 2,
    result: 'confirmed',
  } satisfies AuditInput

  it('constructs complete edit and publication facts for valid tuples', () => {
    expect(createAuditFact(editInput)).toStrictEqual(editInput)
    expect(createAuditFact(publication)).toStrictEqual(publication)
  })

  it('omits malformed delegated attribution from complete audit views', () => {
    const { issuerDid: _issuer, ...missingIssuer } = editInput
    const valid = createAuditFact(editInput)
    const facts = [
      missingIssuer,
      { ...editInput, issuerDid: 7 },
      { ...retryInput, issuerDid },
      valid,
    ] as readonly AuditFact[]
    const scopes = [
      { kind: 'resource-manager', representedDid, resource },
      { kind: 'space-manager', representedDid, spaceUri },
      { kind: 'keeper', representedDid },
    ] as const
    const before = structuredClone({ facts, scopes })
    expect(viewAudit(facts, scopes)).toStrictEqual([editInput])
    expect({ facts, scopes }).toStrictEqual(before)
  })

  it('constructs and projects keeper approval without an issuer or recovery reason', () => {
    const input = {
      ...context,
      actor: human,
      operation: 'keeper-approval',
      result: 'recorded',
      reason: 'quorum-unavailable',
    } as const
    const expected = {
      ...context,
      actor: { kind: 'human', did: issuerDid },
      operation: 'keeper-approval',
      result: 'recorded',
    }
    const fact = createAuditFact(input)
    expect(fact).toStrictEqual(expected)
    expect(
      viewAudit([fact], [{ kind: 'keeper', representedDid }]),
    ).toStrictEqual([expected])
  })

  it('denies a keeper publication and audience grant facts even with a matching space field', () => {
    const grantChange: AuditFact = {
      ...context,
      actor: { kind: 'human', did: issuerDid },
      operation: 'grant-change',
      resource,
      grant,
      spaceUri,
      result: 'removed',
    }
    const keeper = { kind: 'keeper', representedDid, spaceUri } as const
    expectEmptyAuditView([publication, grantChange], [keeper])
  })

  it('preserves the app, issuer, and represented DID as distinct identities on the edit', () => {
    const input = {
      ...context,
      actor: { ...actor, credential: 'must-drop' },
      issuerDid,
      operation: 'edit' as const,
      resource: { ...resource, title: 'private-title' },
      revision: { ...revision, content: 'private-content' },
      publishedAuthorDid: representedDid,
    }
    const fact = createAuditFact(input)
    expect(JSON.stringify(fact)).toBe(
      JSON.stringify(createAuditFact(editInput)),
    )
    expect(
      JSON.parse(
        JSON.stringify(
          viewAudit(
            [fact],
            [{ kind: 'resource-manager', representedDid, resource }],
          ),
        ),
      ),
    ).toEqual([
      { ...context, actor, issuerDid, operation: 'edit', resource, revision },
    ])
  })

  it('correlates attempts to the original revision and hides other placements and grants', () => {
    const first = createAuditFact(publication)
    const hidden = createAuditFact({
      ...publication,
      placement: {
        spaceUri: hiddenSpace,
        placementUri: `${hiddenSpace}/${representedDid}/app.bsky.feed.post/eva02`,
      },
      grant: { grantId: 'geofront', generation: 1 },
    })
    const grantChange = createAuditFact({
      ...context,
      actor: human,
      operation: 'grant-change',
      resource,
      grant,
      spaceUri,
      result: 'removed',
    })
    const hiddenGrant = createAuditFact({
      ...context,
      actor: human,
      operation: 'grant-change',
      resource,
      grant,
      spaceUri: hiddenSpace,
      result: 'added',
    })
    const facts = [
      createAuditFact(editInput),
      first,
      hidden,
      createAuditFact(retryInput),
      grantChange,
      hiddenGrant,
    ]
    expect(
      JSON.parse(
        JSON.stringify(
          viewAudit(facts, [
            { kind: 'space-manager', representedDid, spaceUri },
          ]),
        ),
      ),
    ).toEqual([
      publication,
      { ...publicationFields, actor: service, attempt: 2, result: 'confirmed' },
      {
        ...context,
        actor: { kind: 'human', did: issuerDid },
        operation: 'grant-change',
        resource,
        grant,
        spaceUri,
        result: 'removed',
      },
    ])
    expect(
      viewAudit(facts, [
        { kind: 'space-manager', representedDid, spaceUri: hiddenSpace },
      ]),
    ).toEqual([hidden, hiddenGrant])
    expectEmptyAuditView(facts, [
      { kind: 'space-manager', representedDid: organizationDid, spaceUri },
    ])
    expectEmptyAuditView(facts, [])
  })

  it('projects only repository governance facts to the current keeper and strips private evidence', () => {
    const approval = createAuditFact({
      ...context,
      actor: human,
      operation: 'keeper-approval',
      result: 'recorded',
    })
    const recoveryInput = {
      ...context,
      actor: human,
      operation: 'recovery',
      result: 'approved',
      reason: 'quorum-unavailable',
      evidence: 'private-recovery-evidence',
    } as const
    const recovery = createAuditFact(recoveryInput)
    const departure = createAuditFact({
      ...context,
      actor: human,
      operation: 'repository-lifecycle',
      transition: 'depart',
      result: 'applied',
    })
    const archive = createAuditFact({
      ...context,
      actor: human,
      operation: 'resource-lifecycle',
      resource,
      transition: 'archive',
      result: 'applied',
    })
    const edit = createAuditFact(editInput)
    const facts = [
      edit,
      createAuditFact(retryInput),
      approval,
      recovery,
      departure,
      archive,
    ]
    const visibleHuman = { kind: 'human', did: issuerDid }
    expect(
      JSON.parse(
        JSON.stringify(viewAudit(facts, [{ kind: 'keeper', representedDid }])),
      ),
    ).toEqual([
      {
        ...context,
        actor: visibleHuman,
        operation: 'keeper-approval',
        result: 'recorded',
      },
      {
        ...context,
        actor: visibleHuman,
        operation: 'recovery',
        result: 'approved',
        reason: 'quorum-unavailable',
      },
      {
        ...context,
        actor: visibleHuman,
        operation: 'repository-lifecycle',
        transition: 'depart',
        result: 'applied',
      },
    ])
    expectEmptyAuditView(facts, [
      { kind: 'keeper', representedDid: organizationDid },
    ])
    expect(
      viewAudit(facts, [
        { kind: 'resource-manager', representedDid, resource },
      ]),
    ).toEqual([
      edit,
      {
        ...context,
        actor: visibleHuman,
        operation: 'resource-lifecycle',
        resource,
        transition: 'archive',
        result: 'applied',
      },
    ])
    expectEmptyAuditView(facts, [
      {
        kind: 'resource-manager',
        representedDid,
        resource: { ...resource, resourceId: 'entry-plug' },
      },
    ])
  })

  const invalidPlacements = [
    {
      ...publication,
      placement: { spaceUri, placementUri: spaceUri },
    },
    {
      ...publication,
      placement: {
        spaceUri,
        placementUri: `${hiddenSpace}/${representedDid}/app.bsky.feed.post/eva03`,
      },
    },
  ]

  it('rejects publication with an invalid or mismatched placement at construction', () => {
    for (const invalid of invalidPlacements) {
      const before = structuredClone(invalid)
      expect(() => createAuditFact(invalid)).toThrow(InvalidAuditFactError)
      expect(() => createAuditFact(invalid)).toThrow(
        expect.objectContaining({
          code: 'InvalidAuditFact',
          message: 'Audit fact has an inconsistent scope or invalid tuple',
        }),
      )
      expect(invalid).toStrictEqual(before)
    }
  })

  it('hides publication facts whose placement URI is invalid or belongs to another space', () => {
    const facts = invalidPlacements
    expect(
      viewAudit(facts, [{ kind: 'space-manager', representedDid, spaceUri }]),
    ).toEqual([])
    expect(
      viewAudit(facts, [
        { kind: 'space-manager', representedDid, spaceUri: hiddenSpace },
      ]),
    ).toEqual([])
  })

  it.each([0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid audit ordinals and generations at construction and projection (%s)',
    (invalid) => {
      const invalidRevision = { ...revision, ordinal: invalid }
      const invalidGrant = { ...grant, generation: invalid }
      const invalidFacts: AuditInput[] = [
        {
          ...context,
          actor,
          issuerDid,
          operation: 'edit',
          resource,
          revision: invalidRevision,
        },
        { ...publication, revision: invalidRevision },
        { ...publication, grant: invalidGrant },
        {
          ...context,
          actor: human,
          operation: 'grant-change',
          resource,
          spaceUri,
          grant: invalidGrant,
          result: 'removed',
        },
      ]
      for (const fact of invalidFacts) {
        expect(() => createAuditFact(fact)).toThrow(InvalidAuditFactError)
      }
      expect(
        viewAudit(invalidFacts, [
          { kind: 'space-manager', representedDid, spaceUri },
          { kind: 'resource-manager', representedDid, resource },
        ]),
      ).toEqual([])
    },
  )

  it('rejects contradictory repository attribution at construction and hides it in whole views', () => {
    const otherResource = {
      sharedDid: organizationDid,
      resourceId: 'entry-plug',
    }
    const mismatched: AuditInput[] = [
      { ...publication, resource: otherResource },
      {
        ...context,
        actor: human,
        operation: 'grant-change',
        resource: otherResource,
        spaceUri,
        grant,
        result: 'removed',
      },
      {
        ...context,
        actor,
        issuerDid,
        operation: 'edit',
        resource: otherResource,
        revision,
      },
      {
        ...context,
        actor: human,
        operation: 'resource-lifecycle',
        resource: otherResource,
        transition: 'archive',
        result: 'applied',
      },
    ]
    for (const fact of mismatched) {
      expect(() => createAuditFact(fact)).toThrow(InvalidAuditFactError)
    }
    const valid = createAuditFact(publication)
    const facts: AuditFact[] = [...mismatched, valid]
    expect(
      JSON.parse(
        JSON.stringify(
          viewAudit(facts, [
            { kind: 'space-manager', representedDid, spaceUri },
            {
              kind: 'resource-manager',
              representedDid,
              resource: otherResource,
            },
          ]),
        ),
      ),
    ).toEqual([publication])
    expect(
      viewAudit(facts, [
        { kind: 'space-manager', representedDid: organizationDid, spaceUri },
      ]),
    ).toEqual([])
  })
})
