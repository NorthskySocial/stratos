import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { PostValidator, StratosConfig, StratosValidationError } from '../src'

describe('PostValidator', () => {
  const config: StratosConfig = {
    allowedDomains: ['engineering', 'leadership'],
    serviceDid: 'did:web:stratos.actor',
    retentionDays: 30,
  }

  const validator = new PostValidator(config)

  it('should validate a valid post', () => {
    const record = {
      text: 'Hello Stratos!',
      boundary: {
        values: [{ value: 'engineering' }],
      },
    }
    expect(() => validator.validate(record)).not.toThrow()
  })

  it('should throw if boundary is missing', () => {
    const record = {
      text: 'Hello Stratos!',
    }
    expect(() => validator.validate(record)).toThrow(StratosValidationError)
    expect(() => validator.validate(record)).toThrow(
      'Record must have a boundary',
    )
  })

  it('should throw if domain is not allowed', () => {
    const record = {
      text: 'Hello Stratos!',
      boundary: {
        values: [{ value: 'marketing' }],
      },
    }
    expect(() => validator.validate(record)).toThrow(StratosValidationError)
    expect(() => validator.validate(record)).toThrow(
      "Domain 'marketing' is not allowed",
    )
  })

  it('should validate qualified boundary belonging to this service', () => {
    const record = {
      text: 'Hello Stratos!',
      boundary: {
        values: [{ value: 'did:web:stratos.actor/engineering' }],
      },
    }
    expect(() => validator.validate(record)).not.toThrow()
  })

  it('should throw if qualified boundary belongs to another service', () => {
    const record = {
      text: 'Hello Stratos!',
      boundary: {
        values: [{ value: 'did:web:other.actor/engineering' }],
      },
    }
    expect(() => validator.validate(record)).toThrow(StratosValidationError)
    expect(() => validator.validate(record)).toThrow(
      'does not belong to this service',
    )
  })

  it('should validate reply boundary consistency', () => {
    const parentBoundaries = ['engineering', 'leadership']
    const record = {
      text: 'Reply!',
      boundary: {
        values: [{ value: 'engineering' }],
      },
      reply: {
        root: { uri: 'at://did:plc:123/zone.stratos.feed.post/1', cid: 'cid1' },
        parent: {
          uri: 'at://did:plc:123/zone.stratos.feed.post/1',
          cid: 'cid1',
        },
      },
    }
    expect(() => validator.validate(record, parentBoundaries)).not.toThrow()
  })

  it('should throw if reply boundary expands beyond parent', () => {
    const parentBoundaries = ['engineering']
    const record = {
      text: 'Reply!',
      boundary: {
        values: [{ value: 'leadership' }],
      },
      reply: {
        root: { uri: 'at://did:plc:123/zone.stratos.feed.post/1', cid: 'cid1' },
        parent: {
          uri: 'at://did:plc:123/zone.stratos.feed.post/1',
          cid: 'cid1',
        },
      },
    }
    expect(() => validator.validate(record, parentBoundaries)).toThrow(
      StratosValidationError,
    )
    expect(() => validator.validate(record, parentBoundaries)).toThrow(
      'expands beyond parent boundaries',
    )
  })

  it('should throw if reply crosses namespace', () => {
    const record = {
      text: 'Reply!',
      boundary: {
        values: [{ value: 'engineering' }],
      },
      reply: {
        root: { uri: 'at://did:plc:123/app.bsky.feed.post/1', cid: 'cid1' },
        parent: { uri: 'at://did:plc:123/app.bsky.feed.post/1', cid: 'cid1' },
      },
    }
    expect(() => validator.validate(record)).toThrow(StratosValidationError)
    expect(() => validator.validate(record)).toThrow(
      'Replies cannot cross namespace boundaries',
    )
  })

  it('should throw if embed crosses namespace', () => {
    const record = {
      text: 'Embed!',
      boundary: {
        values: [{ value: 'engineering' }],
      },
      embed: {
        $type: 'app.bsky.embed.record',
        record: { uri: 'at://did:plc:123/app.bsky.feed.post/1', cid: 'cid1' },
      },
    }
    expect(() => validator.validate(record)).toThrow(StratosValidationError)
    expect(() => validator.validate(record)).toThrow(
      'Stratos records cannot embed non-Stratos content',
    )
  })

  it('should reject app.bsky.embed.recordWithMedia referencing bsky post by default', () => {
    const record = {
      text: 'Embed with media!',
      boundary: {
        values: [{ value: 'engineering' }],
      },
      embed: {
        $type: 'app.bsky.embed.recordWithMedia',
        record: {
          $type: 'app.bsky.embed.record',
          record: {
            uri: 'at://did:plc:spikespiegel/app.bsky.feed.post/3kpub',
            cid: 'cid1',
          },
        },
        media: { $type: 'app.bsky.embed.images', images: [] },
      },
    }
    expect(() => validator.validate(record)).toThrow(
      expect.objectContaining({
        code: 'CrossNamespaceEmbed',
        message: 'Stratos records cannot embed non-Stratos content',
      }),
    )
  })

  it('should reject app.bsky.embed.record and recordWithMedia when allowPublicQuoteEmbeds is explicitly false', () => {
    const strictValidator = new PostValidator({
      ...config,
      allowPublicQuoteEmbeds: false,
    })
    const boundary = { values: [{ value: 'engineering' }] }
    const uri = 'at://did:plc:spikespiegel/app.bsky.feed.post/3kpub'

    for (const embed of [
      { $type: 'app.bsky.embed.record', record: { uri, cid: 'cid1' } },
      {
        $type: 'app.bsky.embed.recordWithMedia',
        record: {
          $type: 'app.bsky.embed.record',
          record: { uri, cid: 'cid1' },
        },
        media: { $type: 'app.bsky.embed.images', images: [] },
      },
    ]) {
      expect(() => strictValidator.validate({ boundary, embed })).toThrow(
        expect.objectContaining({
          code: 'CrossNamespaceEmbed',
          message: 'Stratos records cannot embed non-Stratos content',
        }),
      )
    }
  })

  describe('with allowPublicQuoteEmbeds enabled', () => {
    const publicValidator = new PostValidator({
      ...config,
      allowPublicQuoteEmbeds: true,
    })
    const boundary = { values: [{ value: 'engineering' }] }
    const canonicalBskyUri =
      'at://did:plc:spikespiegel/app.bsky.feed.post/3kpub'

    it('accepts app.bsky.embed.record and recordWithMedia referencing canonical public posts', () => {
      expect(() =>
        publicValidator.validate({
          boundary,
          embed: {
            $type: 'app.bsky.embed.record',
            record: { uri: canonicalBskyUri, cid: 'cid1' },
          },
        }),
      ).not.toThrow()

      expect(() =>
        publicValidator.validate({
          boundary,
          embed: {
            $type: 'app.bsky.embed.recordWithMedia',
            record: {
              $type: 'app.bsky.embed.record',
              record: { uri: canonicalBskyUri, cid: 'cid1' },
            },
            media: { $type: 'app.bsky.embed.images', images: [] },
          },
        }),
      ).not.toThrow()
    })

    it('still rejects replies to public posts and non-canonical or space-form bsky embeds', () => {
      expect(() =>
        publicValidator.validate({
          boundary,
          reply: {
            root: { uri: canonicalBskyUri, cid: 'cid1' },
            parent: { uri: canonicalBskyUri, cid: 'cid1' },
          },
        }),
      ).toThrow(expect.objectContaining({ code: 'CrossNamespaceReply' }))

      for (const badUri of [
        'at:space/did:web:bebop.example/zone.stratos.space.feed/crew/did:plc:spikespiegel/app.bsky.feed.post/3kpub',
        'AT://did:plc:spikespiegel/app.bsky.feed.post/3kpub',
        'did:plc:spikespiegel/app.bsky.feed.post/3kpub',
        'at://did:plc:spikespiegel/app.bsky.feed.post',
        'at://did:plc:spikespiegel/app.bsky.feed.post/3kpub/extra',
      ]) {
        expect(() =>
          publicValidator.validate({
            boundary,
            embed: { media: { record: { uri: badUri, cid: 'cid1' } } },
          }),
        ).toThrow(
          expect.objectContaining({
            code: 'CrossNamespaceEmbed',
            message: 'Stratos records cannot embed non-Stratos content',
          }),
        )
      }
    })
  })

  describe('record URIs of both custodies', () => {
    const corpus = JSON.parse(
      readFileSync(
        new URL(
          '../../test/spaces-alignment/november/fixtures/space-uri-conformance.json',
          import.meta.url,
        ),
        'utf8',
      ),
    ) as { invalid: Array<{ name: string; input: string }> }
    const LEGACY_SPACE_RECORD_URI = corpus.invalid.find(
      (entry) => entry.name === 'the old spelling of a record',
    )?.input as string
    const space = 'at:space/did:web:bebop.example/zone.stratos.space.feed/crew'
    const author = 'did:plc:fayevalentine'
    const rows: Array<[string, string, 'accepted' | 'refused']> = [
      [
        'a custody stratos post',
        `at://${author}/zone.stratos.feed.post/3k`,
        'accepted',
      ],
      [
        'a custody bsky post',
        `at://${author}/app.bsky.feed.post/3k`,
        'refused',
      ],
      [
        'a space record of a stratos collection',
        `${space}/${author}/zone.stratos.feed.post/3k`,
        'accepted',
      ],
      [
        'a space record of a bsky collection',
        `${space}/${author}/app.bsky.feed.post/3k`,
        'refused',
      ],
      ['a legacy space record', LEGACY_SPACE_RECORD_URI, 'refused'],
      ['a string that is no URI', 'hello', 'refused'],
      [
        'a seven-part at:// URI',
        `at://${author}/zone.stratos.feed.post/3k/a/b/c`,
        'refused',
      ],
      [
        'a bsky record URI with a trailing part',
        `at://${author}/app.bsky.feed.post/3k/extra`,
        'refused',
      ],
      [
        'a bsky collection URI without a record key',
        `at://${author}/app.bsky.feed.post`,
        'refused',
      ],
      [
        'a bsky record URI with an upper-case scheme',
        `AT://${author}/app.bsky.feed.post/3k`,
        'refused',
      ],
      [
        'a bsky record URI without a scheme',
        `${author}/app.bsky.feed.post/3k`,
        'refused',
      ],
    ]
    const boundary = { values: [{ value: 'engineering' }] }

    it.each(rows)('reply parent and root: %s is %s', (_name, uri, outcome) => {
      const record = {
        boundary,
        reply: { parent: { uri, cid: 'c' }, root: { uri, cid: 'c' } },
      }
      if (outcome === 'accepted') {
        expect(() => validator.validate(record)).not.toThrow()
      } else {
        expect(() => validator.validate(record)).toThrow(
          expect.objectContaining({ code: 'CrossNamespaceReply' }),
        )
      }
    })

    it.each(['parent', 'root'] as const)(
      'refuses a legacy space record as the reply %s alone',
      (field) => {
        const good = {
          uri: `at://${author}/zone.stratos.feed.post/3k`,
          cid: 'c',
        }
        const bad = { uri: LEGACY_SPACE_RECORD_URI, cid: 'c' }
        const record = {
          boundary,
          reply:
            field === 'parent'
              ? { parent: bad, root: good }
              : { parent: good, root: bad },
        }
        expect(() => validator.validate(record)).toThrow(
          expect.objectContaining({ code: 'CrossNamespaceReply' }),
        )
      },
    )

    // The embed rule only refuses a bsky collection, so a string that names no
    // collection is left to the lexicon check.
    const unclassified = new Set([
      'a legacy space record',
      'a string that is no URI',
      'a seven-part at:// URI',
    ])

    it.each(rows)('embed: %s is %s', (name, uri, outcome) => {
      const record = { boundary, embed: { record: { uri, cid: 'c' } } }
      if (outcome === 'accepted' || unclassified.has(name)) {
        expect(() => validator.validate(record)).not.toThrow()
      } else {
        expect(() => validator.validate(record)).toThrow(
          expect.objectContaining({ code: 'CrossNamespaceEmbed' }),
        )
      }
    })

    it('answers with a validation error, never another error, for a reply without uris', () => {
      expect(() =>
        validator.validate({ boundary, reply: { parent: {}, root: null } }),
      ).toThrow(expect.objectContaining({ code: 'CrossNamespaceReply' }))
      expect(() =>
        validator.validate({ boundary, reply: { parent: { uri: 7 } } }),
      ).toThrow(expect.objectContaining({ code: 'CrossNamespaceReply' }))
    })
  })
})

describe('PostValidator with loosely spelled Stratos references', () => {
  const validator = new PostValidator({
    serviceDid: 'did:web:nerv.tokyo.jp',
    allowedDomains: ['engineering'],
    retentionDays: 90,
  })
  const boundary = { values: [{ value: 'engineering' }] }
  const looseStratosUris: Array<[string, string]> = [
    ['an upper-case scheme', 'AT://did:plc:rei/zone.stratos.feed.post/eva00'],
    ['a mixed-case scheme', 'At://did:plc:rei/zone.stratos.feed.post/eva00'],
    ['no scheme', 'did:plc:rei/zone.stratos.feed.post/eva00'],
    ['an extra part', 'at://did:plc:rei/zone.stratos.feed.post/eva00/unit01'],
    ['no record key', 'at://did:plc:rei/zone.stratos.feed.post'],
    ['an empty collection part', 'at://did:plc:rei//zone.stratos.feed.post'],
  ]

  it.each(looseStratosUris)(
    'lets a Stratos post embed one spelled with %s',
    (_name, uri) => {
      expect(() =>
        validator.validate({ boundary, embed: { record: { uri, cid: 'c' } } }),
      ).not.toThrow()
    },
  )

  it('lets a Stratos post embed a record of a collection in neither namespace, as the post rule does', () => {
    expect(() =>
      validator.validate({
        boundary,
        embed: {
          record: { uri: 'at://did:plc:rei/com.example.misc/eva00', cid: 'c' },
        },
      }),
    ).not.toThrow()
  })

  it.each(looseStratosUris)(
    'refuses one spelled with %s as a reply root',
    (_name, uri) => {
      const good = {
        uri: 'at://did:plc:rei/zone.stratos.feed.post/eva00',
        cid: 'c',
      }
      expect(() =>
        validator.validate({
          boundary,
          reply: { parent: good, root: { uri, cid: 'c' } },
        }),
      ).toThrow(expect.objectContaining({ code: 'CrossNamespaceReply' }))
    },
  )
})
