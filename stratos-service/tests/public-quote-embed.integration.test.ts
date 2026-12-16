import { afterEach, describe, expect, it } from 'vitest'
import {
  asMember,
  HARNESS_ENGINEERING,
  startSqliteWriteHarness,
  type WriteHarness,
} from './helpers/write-harness.js'

const CREATE = 'zone.stratos.repo.createRecord'
const POST = 'zone.stratos.feed.post'
const SPIKE = 'did:plc:spikespiegel'
const PUBLIC_POST_URI = 'at://did:plc:fayevalentine/app.bsky.feed.post/3kpub'
const PUBLIC_POST_CID =
  'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'
const CREATED_AT = '1998-04-03T00:00:00.000Z'

function recordQuoteEmbed(uri: unknown = PUBLIC_POST_URI) {
  return {
    $type: 'app.bsky.embed.record',
    record: { uri, cid: PUBLIC_POST_CID },
  }
}

function recordWithMediaQuoteEmbed(uri: unknown = PUBLIC_POST_URI) {
  return {
    $type: 'app.bsky.embed.recordWithMedia',
    record: {
      $type: 'app.bsky.embed.record',
      record: { uri, cid: PUBLIC_POST_CID },
    },
    media: {
      $type: 'app.bsky.embed.external',
      external: {
        uri: 'https://bebop.example',
        title: 'Bebop',
        description: 'Space cowboy',
      },
    },
  }
}

describe('public quote embed switch integration', () => {
  let harness: WriteHarness | undefined

  afterEach(async () => {
    await harness?.close()
    harness = undefined
  })

  it('rejects app.bsky.embed.record and recordWithMedia by default', async () => {
    harness = await startSqliteWriteHarness()
    await harness.enrollMember(SPIKE, [HARNESS_ENGINEERING])

    for (const [rkey, embed] of [
      ['quote01', recordQuoteEmbed()],
      ['quote02', recordWithMediaQuoteEmbed()],
    ] as const) {
      const res = await harness.call(CREATE, asMember(SPIKE), {
        boundary: HARNESS_ENGINEERING,
        repo: SPIKE,
        collection: POST,
        rkey,
        record: {
          $type: POST,
          text: 'Quote attempt',
          embed,
          createdAt: CREATED_AT,
        },
      })
      expect(res.status).toBe(400)
      expect(res.body).toEqual({
        error: 'InvalidRecord',
        message: 'cannot embed bsky content',
      })
    }
  })

  it('accepts and stores app.bsky.embed.record and recordWithMedia unchanged when enabled', async () => {
    harness = await startSqliteWriteHarness({ allowPublicQuoteEmbeds: true })
    await harness.enrollMember(SPIKE, [HARNESS_ENGINEERING])

    const recordEmbedRes = await harness.call(CREATE, asMember(SPIKE), {
      boundary: HARNESS_ENGINEERING,
      repo: SPIKE,
      collection: POST,
      rkey: 'quote01',
      record: {
        $type: POST,
        text: 'Quote post',
        embed: recordQuoteEmbed(),
        createdAt: CREATED_AT,
      },
    })
    expect(recordEmbedRes.status).toBe(200)

    const storedQuote = await harness.recordRows(
      `at://${SPIKE}/${POST}/quote01`,
    )
    expect(storedQuote.record?.value.embed).toEqual(recordQuoteEmbed())

    const mediaEmbedRes = await harness.call(CREATE, asMember(SPIKE), {
      boundary: HARNESS_ENGINEERING,
      repo: SPIKE,
      collection: POST,
      rkey: 'quote02',
      record: {
        $type: POST,
        text: 'Quote post with media',
        embed: recordWithMediaQuoteEmbed(),
        createdAt: CREATED_AT,
      },
    })
    expect(mediaEmbedRes.status).toBe(200)

    const storedMediaQuote = await harness.recordRows(
      `at://${SPIKE}/${POST}/quote02`,
    )
    expect(storedMediaQuote.record?.value.embed).toEqual(
      recordWithMediaQuoteEmbed(),
    )
  })

  it('still rejects replies to public posts and space-form bsky embeds when enabled', async () => {
    harness = await startSqliteWriteHarness({ allowPublicQuoteEmbeds: true })
    await harness.enrollMember(SPIKE, [HARNESS_ENGINEERING])

    const replyRes = await harness.call(CREATE, asMember(SPIKE), {
      boundary: HARNESS_ENGINEERING,
      repo: SPIKE,
      collection: POST,
      rkey: 'reply01',
      record: {
        $type: POST,
        text: 'Public reply attempt',
        reply: {
          parent: { uri: PUBLIC_POST_URI, cid: PUBLIC_POST_CID },
          root: { uri: PUBLIC_POST_URI, cid: PUBLIC_POST_CID },
        },
        createdAt: CREATED_AT,
      },
    })
    expect(replyRes.status).toBe(400)
    expect(replyRes.body).toEqual({
      error: 'InvalidRecord',
      message: 'cannot reply to a non-stratos record',
    })

    const spaceBskyUri =
      'at:space/did:web:nerv.tokyo.jp/zone.stratos.space.feed/engineering/did:plc:fayevalentine/app.bsky.feed.post/3kpub'
    const spaceEmbedRes = await harness.call(CREATE, asMember(SPIKE), {
      boundary: HARNESS_ENGINEERING,
      repo: SPIKE,
      collection: POST,
      rkey: 'quote03',
      record: {
        $type: POST,
        text: 'Space bsky embed attempt',
        embed: recordWithMediaQuoteEmbed(spaceBskyUri),
        createdAt: CREATED_AT,
      },
    })
    expect(spaceEmbedRes.status).toBe(400)
    expect(spaceEmbedRes.body).toEqual({
      error: 'InvalidRecord',
      message: 'cannot embed bsky content',
    })
  })

  it('returns 400 InvalidRecord when embed.record.record.uri is non-string under validate: false', async () => {
    harness = await startSqliteWriteHarness({ allowPublicQuoteEmbeds: true })
    await harness.enrollMember(SPIKE, [HARNESS_ENGINEERING])

    const res = await harness.call(CREATE, asMember(SPIKE), {
      boundary: HARNESS_ENGINEERING,
      repo: SPIKE,
      collection: POST,
      rkey: 'baduri01',
      validate: false,
      record: {
        $type: POST,
        text: 'Non-string nested uri',
        embed: recordWithMediaQuoteEmbed(42),
        createdAt: CREATED_AT,
      },
    })
    expect(res.status).toBe(400)
    expect(res.body).toEqual({
      error: 'InvalidRecord',
      message: `Invalid ${POST} record: a reference uri must be a string`,
    })
  })
})
