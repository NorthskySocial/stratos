import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { InvalidRequestError } from '@atproto/xrpc-server'
import { assertCollectionEnabled } from '../src/api/records/validation.js'
import { HOSTED_SPACE_COLLECTIONS } from '../src/shared/space-type-registry.js'
import {
  asMember,
  HARNESS_ENGINEERING,
  startSqliteWriteHarness,
  type WriteHarness,
} from './helpers/write-harness.js'

const POST = 'zone.stratos.feed.post'
const LIKE = 'app.bsky.feed.like'
const REPOST = 'app.bsky.feed.repost'
const CREATE = 'zone.stratos.repo.createRecord'
const PUT = 'zone.stratos.repo.putRecord'
const DELETE = 'zone.stratos.repo.deleteRecord'
const APPLY_WRITES = 'zone.stratos.repo.applyWrites'
const WRITE_TYPE = `${APPLY_WRITES}#`

const SPIKE = 'did:plc:spikespiegel'
const FAYE = 'did:plc:fayevalentine'

const interaction = (
  collection: string,
  subject: { uri: string; cid: string },
) => ({
  $type: collection,
  subject,
  createdAt: '1998-04-03T00:00:00.000Z',
})

describe('assertCollectionEnabled', () => {
  it('allows any collection when disabledCollections is undefined or empty', () => {
    expect(() => assertCollectionEnabled(REPOST, undefined)).not.toThrow()
    expect(() => assertCollectionEnabled(REPOST, [])).not.toThrow()
    expect(() => assertCollectionEnabled(LIKE, [REPOST])).not.toThrow()
  })

  it('throws InvalidCollection when collection is in disabledCollections', () => {
    let caught: unknown
    try {
      assertCollectionEnabled(REPOST, [REPOST])
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(InvalidRequestError)
    expect(caught).toMatchObject({
      customErrorName: 'InvalidCollection',
      message: 'Collection app.bsky.feed.repost is disabled on this service',
    })
  })
})

describe('disabled collections integration', () => {
  let harness: WriteHarness
  let postSubject: { uri: string; cid: string }

  beforeEach(async () => {
    harness = await startSqliteWriteHarness()
    await harness.enrollMember(SPIKE, [HARNESS_ENGINEERING])
    await harness.enrollMember(FAYE, [HARNESS_ENGINEERING])

    const created = await harness.call(CREATE, asMember(SPIKE), {
      boundary: HARNESS_ENGINEERING,
      repo: SPIKE,
      collection: POST,
      rkey: 'bebop01',
      record: {
        $type: POST,
        text: 'see you space cowboy',
        createdAt: '1998-04-03T00:00:00.000Z',
      },
    })
    expect(created.status).toBe(200)
    postSubject = {
      uri: `at://${SPIKE}/${POST}/bebop01`,
      cid: (created.body as { cid: string }).cid,
    }
  })

  afterEach(async () => {
    await harness.close()
  })

  it('refuses create, put, and applyWrites create/update for disabled repost while allowing posts, likes, and deletes', async () => {
    // Seed a repost before disabling app.bsky.feed.repost.
    const seededRepost = await harness.call(CREATE, asMember(FAYE), {
      boundary: HARNESS_ENGINEERING,
      repo: FAYE,
      collection: REPOST,
      rkey: 'swordfish01',
      record: interaction(REPOST, postSubject),
    })
    expect(seededRepost.status).toBe(200)

    const seededBatchRepost = await harness.call(CREATE, asMember(SPIKE), {
      boundary: HARNESS_ENGINEERING,
      repo: SPIKE,
      collection: REPOST,
      rkey: 'redtail01',
      record: interaction(REPOST, postSubject),
    })
    expect(seededBatchRepost.status).toBe(200)

    harness.ctx.cfg.stratos.disabledCollections = [REPOST]

    // HOSTED_SPACE_COLLECTIONS stays static regardless of runtime denylist.
    expect(HOSTED_SPACE_COLLECTIONS).toContain(REPOST)

    // createRecord for repost fails with 400 InvalidCollection.
    const createRes = await harness.call(CREATE, asMember(FAYE), {
      boundary: HARNESS_ENGINEERING,
      repo: FAYE,
      collection: REPOST,
      rkey: 'swordfish02',
      record: interaction(REPOST, postSubject),
    })
    expect(createRes.status).toBe(400)
    expect(createRes.body).toEqual({
      error: 'InvalidCollection',
      message: 'Collection app.bsky.feed.repost is disabled on this service',
    })

    // putRecord for repost fails with 400 InvalidCollection.
    const putRes = await harness.call(PUT, asMember(FAYE), {
      boundary: HARNESS_ENGINEERING,
      repo: FAYE,
      collection: REPOST,
      rkey: 'swordfish01',
      record: interaction(REPOST, postSubject),
    })
    expect(putRes.status).toBe(400)
    expect(putRes.body).toEqual({
      error: 'InvalidCollection',
      message: 'Collection app.bsky.feed.repost is disabled on this service',
    })

    // applyWrites create for repost fails with 400 InvalidCollection.
    const batchCreateRes = await harness.call(APPLY_WRITES, asMember(FAYE), {
      boundary: HARNESS_ENGINEERING,
      repo: FAYE,
      writes: [
        {
          $type: `${WRITE_TYPE}create`,
          collection: REPOST,
          rkey: 'swordfish03',
          value: interaction(REPOST, postSubject),
        },
      ],
    })
    expect(batchCreateRes.status).toBe(400)
    expect(batchCreateRes.body).toEqual({
      error: 'InvalidCollection',
      message: 'Collection app.bsky.feed.repost is disabled on this service',
    })

    // applyWrites update for repost fails with 400 InvalidCollection.
    const batchUpdateRes = await harness.call(APPLY_WRITES, asMember(FAYE), {
      boundary: HARNESS_ENGINEERING,
      repo: FAYE,
      writes: [
        {
          $type: `${WRITE_TYPE}update`,
          collection: REPOST,
          rkey: 'swordfish01',
          value: interaction(REPOST, postSubject),
        },
      ],
    })
    expect(batchUpdateRes.status).toBe(400)
    expect(batchUpdateRes.body).toEqual({
      error: 'InvalidCollection',
      message: 'Collection app.bsky.feed.repost is disabled on this service',
    })

    // Posts and likes still succeed.
    const postRes = await harness.call(CREATE, asMember(FAYE), {
      boundary: HARNESS_ENGINEERING,
      repo: FAYE,
      collection: POST,
      rkey: 'ganymede01',
      record: {
        $type: POST,
        text: 'ganymede elegy',
        createdAt: '1998-04-03T00:00:00.000Z',
      },
    })
    expect(postRes.status).toBe(200)

    const likeRes = await harness.call(CREATE, asMember(FAYE), {
      boundary: HARNESS_ENGINEERING,
      repo: FAYE,
      collection: LIKE,
      rkey: 'like01',
      record: interaction(LIKE, postSubject),
    })
    expect(likeRes.status).toBe(200)

    // deleteRecord of a pre-existing repost still succeeds.
    const deleteRes = await harness.call(DELETE, asMember(FAYE), {
      boundary: HARNESS_ENGINEERING,
      repo: FAYE,
      collection: REPOST,
      rkey: 'swordfish01',
    })
    expect(deleteRes.status).toBe(200)
    expect(
      (await harness.recordRows(`at://${FAYE}/${REPOST}/swordfish01`)).record,
    ).toBeNull()

    // applyWrites #delete of a pre-existing repost still succeeds.
    const batchDeleteRes = await harness.call(APPLY_WRITES, asMember(SPIKE), {
      boundary: HARNESS_ENGINEERING,
      repo: SPIKE,
      writes: [
        {
          $type: `${WRITE_TYPE}delete`,
          collection: REPOST,
          rkey: 'redtail01',
        },
      ],
    })
    expect(batchDeleteRes.status).toBe(200)
    expect(
      (await harness.recordRows(`at://${SPIKE}/${REPOST}/redtail01`)).record,
    ).toBeNull()
  })
})
