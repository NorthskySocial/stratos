import { describe, expect, it, vi } from 'vitest'
import {
  buildPublicationView,
  readAttachment,
  readExactRevision,
  readLatestRevision,
  readLinkedRevision,
  readPreview,
  resolveConfirmedPublications,
} from '../src/shared-resource/identity/resolution.js'
import type {
  ConfirmedPublication,
  ContentCandidate,
  Placement,
  PublicationFacts,
  ResolutionInputs,
  RevisionReference,
} from '../src/shared-resource/identity/types.js'

const REI = 'did:plc:reiayanami'
const ASUKA = 'did:plc:asukalangley'
const RESOURCE = { sharedDid: 'did:plc:nerv', resourceId: 'unit:02' }
const OTHER = { sharedDid: 'did:plc:gehirn', resourceId: RESOURCE.resourceId }
const FOUR = { token: 'z', ordinal: 4 }
const FIVE = { token: 'a', ordinal: 5 }

function placement(space: string, record: string): Placement {
  const spaceUri = `at:space/did:web:nerv.example/zone.stratos.space.feed/${space}`
  return {
    spaceUri,
    placementUri: `${spaceUri}/${ASUKA}/zone.stratos.feed.post/${record}`,
  }
}

const NERV = placement('nerv', 'four')
const TOKYO = placement('tokyo3', 'four')
const GRANT = { grantId: 'grant:current', generation: 2 }

const FOUR_REF = { resource: RESOURCE, revision: FOUR }
const FIVE_REF = { resource: RESOURCE, revision: FIVE }

function binding(
  reference: RevisionReference,
  place: Placement,
): ConfirmedPublication {
  return { ...reference, placement: place, grant: GRANT }
}

const NERV_FOUR = binding(FOUR_REF, NERV)
const TOKYO_FOUR = binding(FOUR_REF, TOKYO)
const NERV_FIVE = binding(FIVE_REF, placement('nerv', 'five'))
const OTHER_FOUR = binding(
  { resource: OTHER, revision: FOUR },
  placement('gehirn', 'four'),
)
const FACTS: PublicationFacts = {
  accepted: [FOUR_REF, FIVE_REF, { resource: OTHER, revision: FOUR }],
  confirmed: [NERV_FOUR, TOKYO_FOUR, NERV_FIVE, OTHER_FOUR],
}

function candidate(publication: ConfirmedPublication): ContentCandidate {
  return {
    ...publication,
    body: `Unit report ${publication.revision.ordinal}`,
    attachments: [],
  }
}

const CANDIDATES = FACTS.confirmed.map(candidate)
const VISIBLE_FOUR = {
  kind: 'found',
  value: { revision: FOUR, body: 'Unit report 4' },
}
const VISIBLE_FIVE = {
  kind: 'found',
  value: { revision: FIVE, body: 'Unit report 5' },
}
const MISSING = { kind: 'missing' }
const ARCHIVED = {
  serving: 'eligible',
  editing: 'frozen',
  publication: 'frozen',
} as const
const DELETED = { ...ARCHIVED, serving: 'withheld' } as const

function inputs(overrides: Partial<ResolutionInputs> = {}): ResolutionInputs {
  return {
    readLifecycle: () => ({
      serving: 'eligible',
      editing: 'open',
      publication: 'open',
    }),
    readPublicationFacts: () => FACTS,
    readCurrentGrants: (resource, reader) => {
      if (resource.sharedDid !== RESOURCE.sharedDid) return []
      if (reader === REI) return [TOKYO_FOUR]
      return reader === ASUKA ? [NERV_FOUR, NERV_FIVE] : []
    },
    readCandidates: () => CANDIDATES,
    ...overrides,
  }
}

describe('confirmed publication identity', () => {
  it('joins two placements to one lineage and separates equal IDs across DIDs', () => {
    expect(resolveConfirmedPublications(RESOURCE, FACTS)).toEqual([
      NERV_FOUR,
      TOKYO_FOUR,
      NERV_FIVE,
    ])
    expect(resolveConfirmedPublications(OTHER, FACTS)).toEqual([OTHER_FOUR])
    expect(
      resolveConfirmedPublications({ ...OTHER, resourceId: 'unknown' }, FACTS),
    ).toEqual([])
  })

  it.each([
    ['a mismatched space key', { ...NERV, spaceUri: TOKYO.spaceUri }],
    [
      'a mismatched space authority',
      {
        ...NERV,
        spaceUri: NERV.spaceUri.replace('nerv.example', 'gehirn.example'),
      },
    ],
    [
      'a mismatched space type',
      { ...NERV, spaceUri: NERV.spaceUri.replace('.feed/', '.other/') },
    ],
    ['an invalid space URI', { ...NERV, spaceUri: 'garbage' }],
    ['an invalid record URI', { ...NERV, placementUri: NERV.spaceUri }],
  ])('rejects %s', (_label, place) => {
    const facts = { ...FACTS, confirmed: [binding(FOUR_REF, place)] }
    expect(resolveConfirmedPublications(RESOURCE, facts)).toEqual([])
  })

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    'rejects an invalid ordinal or generation of %s',
    (value) => {
      const revision = { ...FOUR, ordinal: value }
      expect(
        resolveConfirmedPublications(RESOURCE, {
          accepted: [{ ...FOUR_REF, revision }],
          confirmed: [{ ...NERV_FOUR, revision }],
        }),
      ).toEqual([])
      expect(
        resolveConfirmedPublications(RESOURCE, {
          ...FACTS,
          confirmed: [{ ...NERV_FOUR, grant: { ...GRANT, generation: value } }],
        }),
      ).toEqual([])
    },
  )

  it.each([
    ['one token at two ordinals', { ...FOUR, ordinal: 5 }],
    ['one ordinal for two tokens', { ...FOUR, token: 'conflict' }],
  ])('rejects %s in either order', (_label, revision) => {
    const confirmed = [NERV_FOUR]
    expect(
      resolveConfirmedPublications(RESOURCE, {
        accepted: [FOUR_REF],
        confirmed,
      }),
    ).toEqual([NERV_FOUR])

    const accepted = [FOUR_REF, { resource: RESOURCE, revision }]
    expect(
      resolveConfirmedPublications(RESOURCE, { accepted, confirmed }),
    ).toEqual([])
    expect(
      resolveConfirmedPublications(RESOURCE, {
        accepted: accepted.toReversed(),
        confirmed,
      }),
    ).toEqual([])
  })

  it('rejects a confirmed revision absent from accepted lineage', () => {
    expect(
      resolveConfirmedPublications(RESOURCE, {
        accepted: [FOUR_REF],
        confirmed: [NERV_FOUR, NERV_FIVE],
      }),
    ).toEqual([])
  })
})

describe('media and linked resources', () => {
  const media = {
    reference: 'report-image',
    content: 'synthetic bytes',
    preview: 'synthetic preview',
  }
  const mediaCandidates = CANDIDATES.map((entry) => ({
    ...entry,
    attachments: [media],
  }))
  const state = inputs({ readCandidates: () => mediaCandidates })
  const absent = {
    resource: { ...RESOURCE, resourceId: 'absent' },
    revision: FOUR,
  }

  it('requires an authorized exact revision and its own attachment reference for media', () => {
    expect(readAttachment(state, REI, FOUR_REF, media.reference)).toEqual({
      kind: 'found',
      value: media.content,
    })
    expect(readPreview(state, REI, FOUR_REF, media.reference)).toEqual({
      kind: 'found',
      value: media.preview,
    })
    for (const read of [readAttachment, readPreview]) {
      expect(read(state, REI, FOUR_REF, media.content)).toEqual(MISSING)
      expect(read(state, REI, FIVE_REF, media.reference)).toEqual(MISSING)
      expect(read(state, REI, OTHER_FOUR, media.reference)).toEqual(
        read(state, REI, absent, media.reference),
      )
      expect(read(state, REI, absent, media.reference)).toEqual(MISSING)
    }
  })

  it('requires an unambiguous attachment reference and an existing preview', () => {
    const mediaState = inputs({
      readCandidates: () => [
        {
          ...candidate(TOKYO_FOUR),
          attachments: [
            { reference: 'duplicate', content: media.content },
            { reference: 'duplicate', content: 'different bytes' },
            { reference: 'no-preview', content: media.content },
            { reference: 'empty-preview', content: media.content, preview: '' },
          ],
        },
      ],
    })
    expect(readAttachment(mediaState, REI, FOUR_REF, 'duplicate')).toEqual(
      MISSING,
    )
    expect(readPreview(mediaState, REI, FOUR_REF, 'no-preview')).toEqual(
      MISSING,
    )
    expect(readPreview(mediaState, REI, FOUR_REF, 'empty-preview')).toEqual({
      kind: 'found',
      value: '',
    })
  })

  it('detects divergent media for the same revision without disclosing another placement', () => {
    const differences = [
      [],
      [{ ...media, reference: 'another-image' }],
      [{ ...media, content: 'different bytes' }],
      [{ ...media, preview: 'different preview' }],
    ]
    for (const attachments of differences) {
      const divergent = inputs({
        readCurrentGrants: () => [NERV_FOUR, TOKYO_FOUR],
        readCandidates: () => [
          { ...candidate(NERV_FOUR), attachments: [media] },
          { ...candidate(TOKYO_FOUR), attachments },
        ],
      })
      expect(readAttachment(divergent, REI, FOUR_REF, media.reference)).toEqual(
        MISSING,
      )
    }
  })

  it('checks linked resources independently and returns the same unavailable result', () => {
    const denied = readLinkedRevision(state, REI, OTHER_FOUR)
    expect(denied).toEqual(readLinkedRevision(state, REI, absent))
    expect(denied).toEqual({ kind: 'unavailable-dependency' })
    const authorized = {
      ...state,
      readCurrentGrants: (resource: typeof RESOURCE, reader: string) =>
        resource.sharedDid === OTHER.sharedDid && reader === REI
          ? [OTHER_FOUR]
          : [],
    }
    expect(readLinkedRevision(authorized, REI, OTHER_FOUR)).toEqual(
      VISIBLE_FOUR,
    )
    expect(readLinkedRevision(authorized, ASUKA, OTHER_FOUR)).toEqual(denied)
  })

  it('returns exactly the missing-resource results after deletion for current, history and media reads', () => {
    const archive = {
      ...state,
      readLifecycle: () => ARCHIVED,
    }
    expect(readAttachment(archive, REI, FOUR_REF, media.reference)).toEqual({
      kind: 'found',
      value: media.content,
    })
    const deleted = {
      ...archive,
      readLifecycle: (resource: typeof RESOURCE) =>
        resource.resourceId === RESOURCE.resourceId ? DELETED : undefined,
    }
    expect(readLatestRevision(deleted, REI, RESOURCE)).toEqual(
      readLatestRevision(deleted, REI, absent.resource),
    )
    for (const reference of [FOUR_REF, FIVE_REF]) {
      expect(readExactRevision(deleted, REI, reference)).toEqual(
        readExactRevision(deleted, REI, absent),
      )
      expect(readLinkedRevision(deleted, REI, reference)).toEqual(
        readLinkedRevision(deleted, REI, absent),
      )
      for (const read of [readAttachment, readPreview]) {
        expect(read(deleted, REI, reference, media.reference)).toEqual(
          read(deleted, REI, absent, media.reference),
        )
      }
    }
  })
})

describe('reader resolution', () => {
  it('selects the highest readable ordinal in either arrival order without hinting at a newer revision', () => {
    const reversed = inputs({
      readPublicationFacts: () => ({
        accepted: FACTS.accepted.toReversed(),
        confirmed: FACTS.confirmed.toReversed(),
      }),
      readCandidates: () => CANDIDATES.toReversed(),
    })
    for (const state of [inputs(), reversed]) {
      expect(readLatestRevision(state, REI, RESOURCE)).toEqual(VISIBLE_FOUR)
      expect(readLatestRevision(state, ASUKA, RESOURCE)).toEqual(VISIBLE_FIVE)
      expect(readExactRevision(state, REI, FIVE_REF)).toEqual(MISSING)
      expect(readExactRevision(state, ASUKA, FOUR_REF)).toEqual(VISIBLE_FOUR)
    }
  })

  it('requires content for the latest authorized publication', () => {
    const state = inputs({
      readCandidates: () => [candidate(NERV_FOUR), candidate(TOKYO_FOUR)],
    })
    expect(readLatestRevision(state, ASUKA, RESOURCE)).toEqual(MISSING)
    expect(readExactRevision(state, ASUKA, FIVE_REF)).toEqual(MISSING)
    expect(readExactRevision(state, ASUKA, FOUR_REF)).toEqual(VISIBLE_FOUR)
    expect(readLatestRevision(state, REI, RESOURCE)).toEqual(VISIBLE_FOUR)
  })

  it('requires a matching grant ID, generation, space and placement', () => {
    const wrongGrants = [
      { ...NERV_FOUR, grant: { ...GRANT, generation: 1 } },
      { ...NERV_FOUR, grant: { ...GRANT, grantId: 'wrong' } },
      { ...NERV_FOUR, placement: { ...NERV, spaceUri: TOKYO.spaceUri } },
      {
        ...NERV_FOUR,
        placement: { ...NERV, placementUri: NERV_FIVE.placement.placementUri },
      },
    ]
    for (const wrongGrant of wrongGrants) {
      const state = inputs({ readCurrentGrants: () => [wrongGrant] })
      expect(readExactRevision(state, ASUKA, FOUR_REF)).toEqual(MISSING)
    }
  })

  it('rejects an ambiguous current grant in either order and preserves a distinct grant', () => {
    const replacement = {
      ...NERV_FOUR,
      grant: { ...GRANT, generation: GRANT.generation + 1 },
    }
    const alternate = {
      ...NERV_FOUR,
      grant: { grantId: 'grant:alternate', generation: GRANT.generation },
    }
    for (const grants of [
      [NERV_FOUR, replacement],
      [replacement, NERV_FOUR],
    ]) {
      const ambiguous = inputs({ readCurrentGrants: () => grants })
      expect(readExactRevision(ambiguous, ASUKA, FOUR_REF)).toEqual(MISSING)
      expect(readLatestRevision(ambiguous, ASUKA, RESOURCE)).toEqual(MISSING)

      const withAlternate = inputs({
        readPublicationFacts: () => ({
          ...FACTS,
          confirmed: [...FACTS.confirmed, alternate],
        }),
        readCurrentGrants: () => [...grants, alternate],
        readCandidates: () => [...CANDIDATES, candidate(alternate)],
      })
      expect(readExactRevision(withAlternate, ASUKA, FOUR_REF)).toEqual(
        VISIBLE_FOUR,
      )
    }
  })

  it('keeps exact history readable through another current grant after withdrawal', () => {
    const alternate = {
      ...TOKYO_FOUR,
      grant: { grantId: 'grant:alternate', generation: 7 },
    }
    const state = inputs({
      readPublicationFacts: () => ({
        ...FACTS,
        confirmed: [...FACTS.confirmed, alternate],
      }),
      readCurrentGrants: () => [alternate],
      readCandidates: () => [...CANDIDATES, candidate(alternate)],
    })
    expect(readExactRevision(state, REI, FOUR_REF)).toEqual(VISIBLE_FOUR)
    expect(readExactRevision(state, REI, FIVE_REF)).toEqual(MISSING)
  })

  it('ignores newer pending and failed placements and a candidate that copies the ID', () => {
    const pending = binding(FIVE_REF, placement('tokyo3', 'pending'))
    const failed = binding(FIVE_REF, placement('tokyo3', 'failed'))
    const copied = binding(FOUR_REF, placement('gehirn', 'copied'))
    const state = inputs({
      readCurrentGrants: () => [TOKYO_FOUR, pending, failed, copied],
      readCandidates: () => [
        candidate(pending),
        candidate(failed),
        candidate(copied),
        ...CANDIDATES,
      ],
    })
    expect(readLatestRevision(state, REI, RESOURCE)).toEqual(VISIBLE_FOUR)
    expect(readExactRevision(state, REI, FIVE_REF)).toEqual(MISSING)
    expect(
      readExactRevision(
        { ...state, readCurrentGrants: () => [copied] },
        REI,
        FOUR_REF,
      ),
    ).toEqual(MISSING)
  })

  it('joins candidates on the complete binding', () => {
    const original = candidate(NERV_FOUR)
    const readWithCandidate = (entry: ContentCandidate) =>
      readExactRevision(
        inputs({ readCandidates: () => [entry] }),
        ASUKA,
        FOUR_REF,
      )

    expect(readWithCandidate(original)).toEqual(VISIBLE_FOUR)

    const unmatched: readonly (readonly [string, ContentCandidate])[] = [
      ['sharedDid', { ...original, resource: OTHER }],
      [
        'resourceId',
        { ...original, resource: { ...RESOURCE, resourceId: 'different' } },
      ],
      ['token', { ...original, revision: { ...FOUR, token: 'wrong' } }],
      ['ordinal', { ...original, revision: { ...FOUR, ordinal: 9 } }],
      [
        'spaceUri',
        { ...original, placement: { ...NERV, spaceUri: TOKYO.spaceUri } },
      ],
      [
        'placementUri',
        {
          ...original,
          placement: { ...NERV, placementUri: TOKYO.placementUri },
        },
      ],
      ['generation', { ...original, grant: { ...GRANT, generation: 1 } }],
      ['grantId', { ...original, grant: { ...GRANT, grantId: 'wrong' } }],
    ]
    for (const [field, mismatch] of unmatched) {
      expect(readWithCandidate(mismatch), field).toEqual(MISSING)
    }
    const state = inputs()
    expect(
      readExactRevision(state, ASUKA, {
        ...FOUR_REF,
        revision: { ...FOUR, ordinal: 5 },
      }),
    ).toEqual(MISSING)
    expect(
      readExactRevision(state, ASUKA, {
        ...FOUR_REF,
        revision: { ...FOUR, token: 'wrong' },
      }),
    ).toEqual(MISSING)
  })

  it('requires lifecycle eligibility before consulting publication, grants or content', () => {
    const readPublicationFacts = vi.fn(() => FACTS)
    const readCurrentGrants = vi.fn(() => [NERV_FOUR])
    const readCandidates = vi.fn(() => CANDIDATES)
    for (const decision of [DELETED, undefined]) {
      const readLifecycle = vi.fn(() => decision)
      const state = inputs({
        readLifecycle,
        readPublicationFacts,
        readCurrentGrants,
        readCandidates,
      })
      expect(readExactRevision(state, ASUKA, FOUR_REF)).toEqual(MISSING)
      expect(readLatestRevision(state, ASUKA, RESOURCE)).toEqual(MISSING)
      expect(readLifecycle.mock.calls).toEqual([[RESOURCE], [RESOURCE]])
    }
    expect(readPublicationFacts).not.toHaveBeenCalled()
    expect(readCurrentGrants).not.toHaveBeenCalled()
    expect(readCandidates).not.toHaveBeenCalled()
    const archived = inputs({ readLifecycle: () => ARCHIVED })
    expect(readLatestRevision(archived, REI, RESOURCE)).toEqual(VISIBLE_FOUR)
  })

  it('gives the shared DID and placement author no bypass', () => {
    const state = inputs({ readCurrentGrants: () => [] })
    expect(readExactRevision(state, RESOURCE.sharedDid, FOUR_REF)).toEqual(
      MISSING,
    )
    expect(readLatestRevision(state, ASUKA, RESOURCE)).toEqual(MISSING)
  })

  it('fails closed on conflicting readable content in either order', () => {
    const original = candidate(NERV_FOUR)
    const conflicting = { ...candidate(TOKYO_FOUR), body: 'different report' }
    for (const candidates of [
      [original, conflicting],
      [conflicting, original],
    ]) {
      const state = inputs({
        readCurrentGrants: () => [NERV_FOUR, TOKYO_FOUR],
        readCandidates: () => candidates,
      })
      expect(readExactRevision(state, REI, FOUR_REF)).toEqual(MISSING)
      expect(readLatestRevision(state, REI, RESOURCE)).toEqual(MISSING)
    }
  })
})

describe('offline publication view rebuild', () => {
  function matrix(state: ResolutionInputs) {
    return [REI, ASUKA].map((reader) => [
      readLatestRevision(state, reader, RESOURCE),
      readExactRevision(state, reader, FOUR_REF),
      readExactRevision(state, reader, FIVE_REF),
      readExactRevision(state, reader, OTHER_FOUR),
    ])
  }

  it('rebuilds reader and exact-history decisions from private facts before and after withdrawal', () => {
    const expected = [
      [VISIBLE_FOUR, VISIBLE_FOUR, MISSING, MISSING],
      [VISIBLE_FIVE, VISIBLE_FOUR, VISIBLE_FIVE, MISSING],
    ]
    const withdrawn = [
      [MISSING, MISSING, MISSING, MISSING],
      [VISIBLE_FIVE, VISIBLE_FOUR, VISIBLE_FIVE, MISSING],
    ]
    let current: ResolutionInputs | undefined = inputs(
      buildPublicationView(FACTS),
    )
    expect(matrix(current)).toEqual(expected)
    current = undefined
    const rebuilt = inputs(
      buildPublicationView({
        accepted: FACTS.accepted.toReversed(),
        confirmed: FACTS.confirmed.toReversed(),
      }),
    )
    expect(matrix(rebuilt)).toEqual(expected)
    const readCurrentGrants: ResolutionInputs['readCurrentGrants'] = (
      resource,
      reader,
    ) => (reader === REI ? [] : rebuilt.readCurrentGrants(resource, reader))
    expect(matrix({ ...rebuilt, readCurrentGrants })).toEqual(withdrawn)
    expect(
      matrix(inputs({ ...buildPublicationView(FACTS), readCurrentGrants })),
    ).toEqual(withdrawn)
  })

  it('requires a private binding even with accepted lineage, cached content and a checkpoint', () => {
    const old = inputs(buildPublicationView(FACTS))
    const cached = readExactRevision(old, REI, FOUR_REF)
    expect(cached).toEqual(VISIBLE_FOUR)

    const confirmed = FACTS.confirmed.filter((entry) => entry !== TOKYO_FOUR)
    const copiedId = { ...candidate(TOKYO_FOUR), cached, checkpoint: 'four' }
    const rebuilt = inputs({
      ...buildPublicationView({ ...FACTS, confirmed }),
      readCandidates: () => [copiedId, ...CANDIDATES],
    })
    expect(matrix(rebuilt)).toEqual([
      [MISSING, MISSING, MISSING, MISSING],
      [VISIBLE_FIVE, VISIBLE_FOUR, VISIBLE_FIVE, MISSING],
    ])
  })
})

describe('publication read boundaries', () => {
  it.each([
    ['accepted', { accepted: [OTHER_FOUR], confirmed: [NERV_FOUR] }],
    ['confirmed', { accepted: [FOUR_REF], confirmed: [OTHER_FOUR] }],
  ] as const)(
    'returns missing when the view has no %s map for the requested DID',
    (_label, facts) => {
      const data = {
        facts,
        reference: FOUR_REF,
        grants: [NERV_FOUR],
        candidates: [candidate(NERV_FOUR)],
      }
      const before = structuredClone(data)
      const state = inputs({
        ...buildPublicationView(data.facts),
        readCurrentGrants: () => data.grants,
        readCandidates: () => data.candidates,
      })

      expect(readExactRevision(state, ASUKA, data.reference)).toEqual(MISSING)
      expect(data).toEqual(before)
    },
  )

  it.each([OTHER, { ...RESOURCE, resourceId: 'unit:00' }])(
    'does not borrow accepted lineage from %j',
    (otherResource) => {
      const data = {
        resource: RESOURCE,
        facts: {
          accepted: [{ ...FOUR_REF, resource: otherResource }],
          confirmed: [NERV_FOUR],
        },
      }
      const before = structuredClone(data)

      expect(resolveConfirmedPublications(data.resource, data.facts)).toEqual(
        [],
      )
      expect(data).toEqual(before)
    },
  )

  it('ignores conflicting ordinals in unrelated lineage', () => {
    const facts = {
      accepted: [
        FOUR_REF,
        { resource: OTHER, revision: { ...FOUR, token: 'unrelated' } },
      ],
      confirmed: [NERV_FOUR],
    }

    expect(resolveConfirmedPublications(RESOURCE, facts)).toEqual([NERV_FOUR])
  })

  it('returns missing before consulting grants when there are no confirmations', () => {
    const data = {
      reference: FOUR_REF,
      lifecycle: ARCHIVED,
      facts: { accepted: [FOUR_REF], confirmed: [] },
    }
    const before = structuredClone(data)
    const readLifecycle = vi.fn(() => data.lifecycle)
    const readPublicationFacts = vi.fn(() => data.facts)
    const readCurrentGrants = vi.fn(() => {
      throw new Error('unexpected grant lookup')
    })
    const readCandidates = vi.fn(() => {
      throw new Error('unexpected content lookup')
    })
    const state = inputs({
      readLifecycle,
      readPublicationFacts,
      readCurrentGrants,
      readCandidates,
    })

    expect(readExactRevision(state, ASUKA, data.reference)).toEqual(MISSING)
    expect(data).toEqual(before)
    expect(readLifecycle.mock.calls).toEqual([[RESOURCE]])
    expect(readPublicationFacts.mock.calls).toEqual([[RESOURCE]])
    expect(readCurrentGrants).toHaveBeenCalledTimes(0)
    expect(readCandidates).toHaveBeenCalledTimes(0)
  })

  it('returns missing before consulting content when there is no readable path', () => {
    const data = {
      reference: FOUR_REF,
      lifecycle: ARCHIVED,
      facts: { accepted: [FOUR_REF], confirmed: [NERV_FOUR] },
      grants: [TOKYO_FOUR],
    }
    const before = structuredClone(data)
    const readLifecycle = vi.fn(() => data.lifecycle)
    const readPublicationFacts = vi.fn(() => data.facts)
    const readCurrentGrants = vi.fn(() => data.grants)
    const readCandidates = vi.fn(() => {
      throw new Error('unexpected content lookup')
    })
    const state = inputs({
      readLifecycle,
      readPublicationFacts,
      readCurrentGrants,
      readCandidates,
    })

    expect(readExactRevision(state, ASUKA, data.reference)).toEqual(MISSING)
    expect(data).toEqual(before)
    expect(readLifecycle.mock.calls).toEqual([[RESOURCE]])
    expect(readPublicationFacts.mock.calls).toEqual([[RESOURCE]])
    expect(readCurrentGrants.mock.calls).toEqual([[RESOURCE, ASUKA]])
    expect(readCandidates).toHaveBeenCalledTimes(0)
  })

  it('resolves matching content from two current readable placements', () => {
    const state = inputs({
      readCurrentGrants: () => [NERV_FOUR, TOKYO_FOUR],
      readCandidates: () => [candidate(NERV_FOUR), candidate(TOKYO_FOUR)],
    })

    expect(readExactRevision(state, ASUKA, FOUR_REF)).toEqual(VISIBLE_FOUR)
    expect(readLatestRevision(state, ASUKA, RESOURCE)).toEqual(VISIBLE_FOUR)
  })
})
