import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import axios, { type AxiosResponse } from 'axios'
import express from 'express'
import { decode } from '@atcute/cbor'
import { Secp256k1Keypair } from '@atproto/crypto'
import type { IdResolver } from '@atproto/identity'
import { createServiceJwt, Server as XrpcServer } from '@atproto/xrpc-server'
import {
  computeCid,
  createHydrationContext,
  encodeRecord,
  parseCid,
  RECORD_SUBJECT_TYPE,
  ACCOUNT_SUBJECT_TYPE,
  stratosLexicons,
} from '@northskysocial/stratos-core'

import { StratosActorStore } from '../src/context.js'
import type { AppContext } from '../src/context-types.js'
import type { XrpcServerInternal } from '../src/api/types.js'
import { RepoWriteLocks } from '../src/shared/repo-write-lock.js'
import {
  closeServiceDb,
  createServiceDb,
  migrateServiceDb,
  type ServiceDb,
} from '../src/db'
import {
  CREATE_LABEL_METHOD,
  MODERATION_GET_BLOB_METHOD,
  MODERATION_GET_RECORD_METHOD,
  registerModerationHandlers,
  SqliteLabelStore,
} from '../src/features/moderation/index.js'
import { registerModerationReadHandlers } from '../src/features/moderation/read-handler.js'
import { SqliteEnrollmentStore } from '../src/storage/sqlite/enrollment-store.js'
import { HydrationServiceImpl } from '../src/features/hydration/index.js'
import { ActorStoreRecordResolver } from '../src/features/hydration/adapter.js'
import { EnrollmentBoundaryResolver } from '../src/features/enrollment/adapter.js'
import { BlobAuthServiceImpl } from '../src/features/blob/index.js'
import { createAuthVerifiers } from '../src/infra/auth/verifiers.js'
import { SqliteAdminSessionStore } from '../src/oauth/admin-session-store.js'
import { SqliteAdminUserStore } from '../src/oauth/admin-user-store.js'
import { createMockBlobStore, createTestConfig } from './utils'
import { makeSpaceUri } from './helpers/space-uri.js'
import { expectNoEntryContains, logsDuring } from './helpers/log-capture.js'

const SERVICE_DID = 'did:web:stratos.bebop.test'
const POST_COLLECTION = 'zone.stratos.feed.post'
const DOMAINS_TYPE = 'zone.stratos.boundary.defs#Domains'

const SPIKE_DID = 'did:plc:spike-spiegel'
const FAYE_DID = 'did:plc:faye-valentine'
const JET_DID = 'did:plc:jet-black'
const MISSING_DID = 'did:plc:edward-wong-missing'

const CREW_BOUNDARY = `${SERVICE_DID}/bebop-crew`
const BOUNTIES_BOUNDARY = `${SERVICE_DID}/bounties`
const SECRET_TEXT = 'Three, two, one, lets jam on Ganymede'

type LogFn = (obj: object | string, msg?: string) => void
type LogSpy = Mock<LogFn>

function didDocumentFor(keypair: Secp256k1Keypair) {
  return {
    id: keypair.did(),
    verificationMethod: [
      {
        id: `${keypair.did()}#key`,
        type: 'Multikey',
        controller: keypair.did(),
        publicKeyMultibase: keypair.did().slice('did:key:'.length),
      },
    ],
  }
}

describe('zone.stratos.moderation.getRecord and getBlob', () => {
  let dataDir: string
  let db: ServiceDb
  let actorStore: StratosActorStore
  let enrollmentStore: SqliteEnrollmentStore
  let labelStore: SqliteLabelStore
  let blobstore: ReturnType<typeof createMockBlobStore>
  let moderator: Secp256k1Keypair
  let stranger: Secp256k1Keypair
  let logger: Record<'debug' | 'info' | 'warn' | 'error', LogSpy>
  let ctx: AppContext
  let httpServer: http.Server
  let baseUrl: string
  let idResolver: IdResolver
  let signingKey: Secp256k1Keypair
  let cfg: ReturnType<typeof createTestConfig>

  async function jwt(keypair: Secp256k1Keypair, lxm: string): Promise<string> {
    return createServiceJwt({
      iss: keypair.did(),
      aud: SERVICE_DID,
      lxm,
      keypair,
    })
  }

  function recordUri(rkey: string, did = SPIKE_DID): string {
    return `at://${did}/${POST_COLLECTION}/${rkey}`
  }

  async function seedRecord(
    rkey: string,
    boundaries: string[],
    did = SPIKE_DID,
    blobCids: string[] = [],
  ): Promise<string> {
    if (!(await actorStore.exists(did))) {
      await actorStore.create(did)
    }
    const body = {
      $type: POST_COLLECTION,
      text: SECRET_TEXT,
      boundary: {
        $type: DOMAINS_TYPE,
        values: boundaries.map((value) => ({ value })),
      },
    }
    const cid = parseCid((await computeCid(body)).toString())
    await actorStore.transact(did, async (store) => {
      await store.record.putRecord({
        uri: recordUri(rkey, did),
        cid,
        value: body,
        content: encodeRecord(body),
      })
      for (const blobCid of blobCids) {
        await store.blob.associateBlobWithRecord(
          parseCid(blobCid),
          recordUri(rkey, did),
        )
      }
    })
    return cid.toString()
  }

  async function seedBlob(
    content: string,
    did = SPIKE_DID,
    mimeType?: string,
  ): Promise<{ cid: string; bytes: Uint8Array }> {
    if (!(await actorStore.exists(did))) {
      await actorStore.create(did)
    }
    const bytes = new TextEncoder().encode(content)
    const cid = parseCid((await computeCid({ seed: content })).toString())
    await blobstore.putPermanent(cid, bytes)
    await actorStore.transact(did, async (store) => {
      await store.blob.trackBlob({
        cid,
        mimeType: mimeType ?? 'image/png',
        size: bytes.length,
      })
    })
    return { cid: cid.toString(), bytes }
  }

  async function createLabel(body: Record<string, unknown>) {
    const token = await jwt(moderator, CREATE_LABEL_METHOD)
    return axios.post(`${baseUrl}/xrpc/${CREATE_LABEL_METHOD}`, body, {
      headers: { authorization: `Bearer ${token}` },
      validateStatus: () => true,
    })
  }

  function getRecord(
    uri: string,
    token?: string,
    targetBaseUrl = baseUrl,
  ): Promise<AxiosResponse> {
    return axios.get(`${targetBaseUrl}/xrpc/${MODERATION_GET_RECORD_METHOD}`, {
      params: { uri },
      headers: token ? { authorization: `Bearer ${token}` } : {},
      validateStatus: () => true,
    })
  }

  function getBlob(
    did: string,
    cid: string,
    token?: string,
    targetBaseUrl = baseUrl,
  ): Promise<AxiosResponse<ArrayBuffer>> {
    return axios.get<ArrayBuffer>(
      `${targetBaseUrl}/xrpc/${MODERATION_GET_BLOB_METHOD}`,
      {
        params: { did, cid },
        headers: token ? { authorization: `Bearer ${token}` } : {},
        responseType: 'arraybuffer',
        validateStatus: () => true,
      },
    )
  }

  function buildServer(moderationServiceDids: string[]) {
    const localCfg = {
      ...cfg,
      moderationServiceDids,
    }
    const verifiers = createAuthVerifiers(
      localCfg.service.did,
      idResolver,
      localCfg,
      enrollmentStore,
      new SqliteAdminSessionStore(db),
      new SqliteAdminUserStore(db),
      [],
      {} as never,
      undefined,
      true,
      signingKey,
      undefined,
      logger,
    )
    const boundaryResolver = new EnrollmentBoundaryResolver(enrollmentStore)
    const localCtx = {
      cfg: localCfg,
      serviceDid: SERVICE_DID,
      actorStore,
      enrollmentStore,
      labelStore,
      boundaryResolver,
      blobAuth: new BlobAuthServiceImpl(
        actorStore,
        boundaryResolver,
        labelStore,
        logger,
      ),
      hydrationService: new HydrationServiceImpl(
        new ActorStoreRecordResolver(actorStore, labelStore),
        boundaryResolver,
        logger,
      ),
      repoWriteLocks: new RepoWriteLocks(),
      enrollmentEvents: new EventEmitter(),
      logger,
      authVerifier: verifiers,
    } as unknown as AppContext

    const server = new XrpcServer(stratosLexicons)
    registerModerationHandlers(server, localCtx)
    const app = express()
    app.use(server.router)
    return { app, localCtx }
  }

  beforeEach(async () => {
    dataDir = join(
      tmpdir(),
      `stratos-mod-read-${randomBytes(8).toString('hex')}`,
    )
    await mkdir(dataDir, { recursive: true })
    db = createServiceDb(join(dataDir, 'service.sqlite'))
    await migrateServiceDb(db)
    labelStore = new SqliteLabelStore(db, join(dataDir, 'service.sqlite'))
    enrollmentStore = new SqliteEnrollmentStore(db)
    blobstore = createMockBlobStore()
    actorStore = new StratosActorStore({
      dataDir,
      blobstore: () => blobstore,
      cborToRecord: (content) => decode(content) as Record<string, unknown>,
    })

    moderator = await Secp256k1Keypair.create({ exportable: true })
    stranger = await Secp256k1Keypair.create({ exportable: true })
    signingKey = await Secp256k1Keypair.create()
    const documents = new Map(
      [moderator, stranger].map((kp) => [kp.did(), didDocumentFor(kp)]),
    )
    idResolver = {
      did: { resolve: async (did: string) => documents.get(did) },
    } as unknown as IdResolver

    cfg = createTestConfig(dataDir)
    cfg.service.did = SERVICE_DID
    logger = {
      debug: vi.fn<LogFn>(),
      info: vi.fn<LogFn>(),
      warn: vi.fn<LogFn>(),
      error: vi.fn<LogFn>(),
    }

    await enrollmentStore.enroll({
      did: SPIKE_DID,
      enrolledAt: new Date().toISOString(),
      active: true,
      signingKeyDid: 'did:key:zSpikeKey',
      boundaries: [CREW_BOUNDARY, BOUNTIES_BOUNDARY],
    })
    await enrollmentStore.enroll({
      did: FAYE_DID,
      enrolledAt: new Date().toISOString(),
      active: true,
      signingKeyDid: 'did:key:zFayeKey',
      boundaries: [CREW_BOUNDARY],
    })

    const built = buildServer([moderator.did()])
    ctx = built.localCtx
    httpServer = built.app.listen(0)
    baseUrl = `http://127.0.0.1:${(httpServer.address() as { port: number }).port}`
  })

  afterEach(async () => {
    ctx.repoWriteLocks.destroy()
    await new Promise((resolve) => httpServer.close(resolve))
    await closeServiceDb(db)
    await rm(dataDir, { recursive: true, force: true })
  })

  it('reads a live stratos-custody record with privacy headers and takenDown=false', async () => {
    const expectedCid = await seedRecord('swordfish-ii', [
      CREW_BOUNDARY,
      BOUNTIES_BOUNDARY,
    ])
    const token = await jwt(moderator, MODERATION_GET_RECORD_METHOD)

    const res = await getRecord(recordUri('swordfish-ii'), token)

    expect(res.status).toBe(200)
    expect(res.headers['cache-control']).toBe('private, no-store')
    expect(res.headers['vary']).toBe('Authorization')
    expect(res.data).toEqual({
      uri: recordUri('swordfish-ii'),
      cid: expectedCid,
      value: {
        $type: POST_COLLECTION,
        text: SECRET_TEXT,
        boundary: {
          $type: DOMAINS_TYPE,
          values: [{ value: CREW_BOUNDARY }, { value: BOUNTIES_BOUNDARY }],
        },
      },
      boundaries: [CREW_BOUNDARY, BOUNTIES_BOUNDARY],
      indexedAt: expect.any(String),
      takenDown: false,
    })
    expect('takedownRef' in res.data).toBe(false)
  })

  it('reads a live stratos-custody blob across multiple stream chunks with nosniff and private cache headers', async () => {
    const { cid, bytes } = await seedBlob('swordfish-blueprint-bytes')
    const splitAt = 9
    const realRead = actorStore.read.bind(actorStore)
    vi.spyOn(actorStore, 'read').mockImplementationOnce(async (did, fn) =>
      realRead(did, async (store) => {
        const realGetBlob = store.blob.getBlob.bind(store.blob)
        store.blob.getBlob = async (requestedCid) => {
          const res = await realGetBlob(requestedCid)
          if (!res) return null
          return {
            ...res,
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue(bytes.slice(0, splitAt))
                controller.enqueue(bytes.slice(splitAt))
                controller.close()
              },
            }),
          }
        }
        return fn(store)
      }),
    )
    const token = await jwt(moderator, MODERATION_GET_BLOB_METHOD)

    const res = await getBlob(SPIKE_DID, cid, token)

    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe('image/png')
    expect(res.headers['cache-control']).toBe('private, no-store')
    expect(res.headers['vary']).toBe('Authorization')
    expect(res.headers['x-content-type-options']).toBe('nosniff')
    expect(new Uint8Array(res.data)).toEqual(bytes)
  })

  it('continues serving record and blob after a record !takedown while normal hydration hides them', async () => {
    const { cid: blobCid, bytes } = await seedBlob('red-tail-telemetry')
    const recCid = await seedRecord(
      'jupiter-jazz',
      [CREW_BOUNDARY],
      SPIKE_DID,
      [blobCid],
    )
    const uri = recordUri('jupiter-jazz')

    const fayeContext = createHydrationContext(FAYE_DID, [CREW_BOUNDARY], '')
    // Confirm normal hydration and blob auth allow access before takedown.
    const beforeHydration = await ctx.hydrationService.hydrateRecord(
      { uri },
      fayeContext,
    )
    expect(beforeHydration.status).toBe('success')
    expect(
      await ctx.blobAuth.canAccessBlob(FAYE_DID, SPIKE_DID, parseCid(blobCid)),
    ).toBe(true)

    const labelRes = await createLabel({
      subject: { $type: RECORD_SUBJECT_TYPE, uri },
      val: '!takedown',
      ref: 'case-bebop-01',
    })
    expect(labelRes.status).toBe(200)

    // Normal hydration and blob auth now hide the record and its solo blob.
    const afterHydration = await ctx.hydrationService.hydrateRecord(
      { uri },
      fayeContext,
    )
    expect(afterHydration.status).not.toBe('success')
    expect(
      await ctx.blobAuth.canAccessBlob(FAYE_DID, SPIKE_DID, parseCid(blobCid)),
    ).toBe(false)

    // Moderation read endpoints still serve both.
    const recRes = await getRecord(
      uri,
      await jwt(moderator, MODERATION_GET_RECORD_METHOD),
    )
    expect(recRes.status).toBe(200)
    expect(recRes.headers['cache-control']).toBe('private, no-store')
    expect(recRes.headers['vary']).toBe('Authorization')
    expect(recRes.data).toMatchObject({
      uri,
      cid: recCid,
      boundaries: [CREW_BOUNDARY],
      takenDown: true,
      takedownRef: 'case-bebop-01',
    })

    const blobRes = await getBlob(
      SPIKE_DID,
      blobCid,
      await jwt(moderator, MODERATION_GET_BLOB_METHOD),
    )
    expect(blobRes.status).toBe(200)
    expect(blobRes.headers['cache-control']).toBe('private, no-store')
    expect(blobRes.headers['vary']).toBe('Authorization')
    expect(blobRes.headers['x-content-type-options']).toBe('nosniff')
    expect(new Uint8Array(blobRes.data)).toEqual(bytes)
  })

  it('continues serving record and blob after an account !takedown', async () => {
    const { cid: blobCid, bytes } = await seedBlob('bebop-flight-recorder')
    await seedRecord('asteroid-blues', [CREW_BOUNDARY], SPIKE_DID, [blobCid])
    const uri = recordUri('asteroid-blues')

    const labelRes = await createLabel({
      subject: { $type: ACCOUNT_SUBJECT_TYPE, did: SPIKE_DID },
      val: '!takedown',
      ref: 'case-account-99',
    })
    expect(labelRes.status).toBe(200)

    // Normal hydration and blob auth deny access for an account takedown.
    const accountHydration = await ctx.hydrationService.hydrateRecord(
      { uri },
      createHydrationContext(FAYE_DID, [CREW_BOUNDARY], ''),
    )
    expect(accountHydration.status).not.toBe('success')
    expect(
      await ctx.blobAuth.canAccessBlob(FAYE_DID, SPIKE_DID, parseCid(blobCid)),
    ).toBe(false)

    const recRes = await getRecord(
      uri,
      await jwt(moderator, MODERATION_GET_RECORD_METHOD),
    )
    expect(recRes.status).toBe(200)
    expect(recRes.data.takenDown).toBe(false)
    expect(recRes.data.value).toMatchObject({ text: SECRET_TEXT })

    const blobRes = await getBlob(
      SPIKE_DID,
      blobCid,
      await jwt(moderator, MODERATION_GET_BLOB_METHOD),
    )
    expect(blobRes.status).toBe(200)
    expect(new Uint8Array(blobRes.data)).toEqual(bytes)
  })

  it('returns UnsupportedCustody for at:space/ URIs and RecordNotFound/RepoNotFound/BlobNotFound cleanly', async () => {
    await seedRecord('honky-tonk-women', [CREW_BOUNDARY])
    const recToken = await jwt(moderator, MODERATION_GET_RECORD_METHOD)
    const blobToken = await jwt(moderator, MODERATION_GET_BLOB_METHOD)

    const spaceUri = `${makeSpaceUri(SERVICE_DID, 'zone.stratos.space.feed', 'bebop-crew')}/${SPIKE_DID}/${POST_COLLECTION}/post1`
    const spaceRes = await getRecord(spaceUri, recToken)
    expect(spaceRes.status).toBe(400)
    expect(spaceRes.data.error).toBe('UnsupportedCustody')
    expect(spaceRes.data.message).toBe(
      'PDS-hosted space records are read from the feed generator',
    )

    const badUriRes = await getRecord('not-a-valid-uri', recToken)
    expect(badUriRes.status).toBe(400)
    expect(badUriRes.data.error).toBe('InvalidRequest')
    expect(badUriRes.data.message).toBe('Invalid record URI')

    const missingRepoRecRes = await getRecord(
      recordUri('x', MISSING_DID),
      recToken,
    )
    expect(missingRepoRecRes.status).toBe(400)
    expect(missingRepoRecRes.data.error).toBe('RecordNotFound')
    expect(missingRepoRecRes.data.message).toBe('Record not found')

    const missingRecRes = await getRecord(recordUri('missing-rkey'), recToken)
    expect(missingRecRes.status).toBe(400)
    expect(missingRecRes.data.error).toBe('RecordNotFound')
    expect(missingRecRes.data.message).toBe('Record not found')

    const missingCid = (await computeCid({ seed: 'absent' })).toString()
    const missingRepoBlobRes = await getBlob(MISSING_DID, missingCid, blobToken)
    expect(missingRepoBlobRes.status).toBe(400)
    const missingRepoBody = JSON.parse(
      new TextDecoder().decode(missingRepoBlobRes.data),
    )
    expect(missingRepoBody.error).toBe('RepoNotFound')
    expect(missingRepoBody.message).toBe('Could not find repo')

    const missingBlobRes = await getBlob(SPIKE_DID, missingCid, blobToken)
    expect(missingBlobRes.status).toBe(400)
    const missingBlobBody = JSON.parse(
      new TextDecoder().decode(missingBlobRes.data),
    )
    expect(missingBlobBody.error).toBe('BlobNotFound')
    expect(missingBlobBody.message).toBe('Blob not found')
  })

  it('rejects malformed CID and non-hosted record subject directly in handler without leaking inputs', async () => {
    const captured = new Map<
      string,
      { handler: (ctx: Record<string, unknown>) => Promise<unknown> }
    >()
    registerModerationReadHandlers(
      {
        method: (
          name: string,
          config: {
            handler: (ctx: Record<string, unknown>) => Promise<unknown>
          },
        ) => {
          captured.set(name, config)
        },
      } as never,
      ctx,
    )
    const blobHandler = captured.get(MODERATION_GET_BLOB_METHOD)!.handler
    const badCid = 'invalid-cid-secret-value'

    const { entries } = await logsDuring(logger, async () => {
      await expect(
        blobHandler({
          params: { did: SPIKE_DID, cid: badCid },
          auth: {
            credentials: { type: 'moderation-service', did: moderator.did() },
          },
          req: {},
        }),
      ).rejects.toMatchObject({ message: 'Invalid CID' })
    })
    expectNoEntryContains(entries, [badCid, SPIKE_DID])
  })

  it('falls back to application/octet-stream when blob mimeType is undefined', async () => {
    const { cid, bytes } = await seedBlob('raw-octets')
    const realRead = actorStore.read.bind(actorStore)
    vi.spyOn(actorStore, 'read').mockImplementationOnce(async (did, fn) =>
      realRead(did, async (store) => {
        const realGetBlob = store.blob.getBlob.bind(store.blob)
        store.blob.getBlob = async (requestedCid) => {
          const res = await realGetBlob(requestedCid)
          return res ? { ...res, mimeType: undefined } : null
        }
        return fn(store)
      }),
    )

    const res = await getBlob(
      SPIKE_DID,
      cid,
      await jwt(moderator, MODERATION_GET_BLOB_METHOD),
    )
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe('application/octet-stream')
    expect(new Uint8Array(res.data)).toEqual(bytes)
  })

  it('fails closed with uniform 401 on missing auth, non-allowlisted DID, wrong lxm, user token, or empty allowlist', async () => {
    const { cid: blobCid } = await seedBlob('gate-check-blob')
    await seedRecord('gate-check', [CREW_BOUNDARY], SPIKE_DID, [blobCid])
    const uri = recordUri('gate-check')

    const strangerRec = await getRecord(
      uri,
      await jwt(stranger, MODERATION_GET_RECORD_METHOD),
    )
    const strangerBlob = await getBlob(
      SPIKE_DID,
      blobCid,
      await jwt(stranger, MODERATION_GET_BLOB_METHOD),
    )
    const wrongLxmRec = await getRecord(
      uri,
      await jwt(moderator, MODERATION_GET_BLOB_METHOD),
    )
    const wrongLxmBlob = await getBlob(
      SPIKE_DID,
      blobCid,
      await jwt(moderator, MODERATION_GET_RECORD_METHOD),
    )
    const noAuthRec = await getRecord(uri)
    const noAuthBlob = await getBlob(SPIKE_DID, blobCid)
    const userTokenRec = await getRecord(uri, JET_DID)
    const userTokenBlob = await getBlob(SPIKE_DID, blobCid, JET_DID)

    for (const res of [strangerRec, wrongLxmRec, noAuthRec, userTokenRec]) {
      expect(res.status).toBe(401)
      expect(res.data).toEqual({
        error: 'AuthenticationRequired',
        message: 'Moderation service authorization failed',
      })
    }

    for (const res of [strangerBlob, wrongLxmBlob, noAuthBlob, userTokenBlob]) {
      expect(res.status).toBe(401)
      const body = JSON.parse(new TextDecoder().decode(res.data))
      expect(body).toEqual({
        error: 'AuthenticationRequired',
        message: 'Moderation service authorization failed',
      })
    }

    // Empty STRATOS_MODERATION_SERVICE_DIDS must fail closed even for moderator.
    const emptyServer = buildServer([])
    const emptyHttp = emptyServer.app.listen(0)
    try {
      const emptyUrl = `http://127.0.0.1:${(emptyHttp.address() as { port: number }).port}`
      const emptyRec = await getRecord(
        uri,
        await jwt(moderator, MODERATION_GET_RECORD_METHOD),
        emptyUrl,
      )
      const emptyBlob = await getBlob(
        SPIKE_DID,
        blobCid,
        await jwt(moderator, MODERATION_GET_BLOB_METHOD),
        emptyUrl,
      )
      expect(emptyRec.status).toBe(401)
      expect(emptyRec.data.message).toBe(
        'Moderation service authorization failed',
      )
      expect(emptyBlob.status).toBe(401)
    } finally {
      emptyServer.localCtx.repoWriteLocks.destroy()
      await new Promise((resolve) => emptyHttp.close(resolve))
    }
  })

  it('never logs subject URIs, author DIDs, CIDs, or record contents on success or failure', async () => {
    const { cid: blobCid } = await seedBlob('bebop-confidential-blob')
    const recCid = await seedRecord('sympathy-for-the-devil', [CREW_BOUNDARY])
    const uri = recordUri('sympathy-for-the-devil')
    await createLabel({
      subject: { $type: RECORD_SUBJECT_TYPE, uri },
      val: '!takedown',
      ref: 'case-redacted-ref',
    })

    const recToken = await jwt(moderator, MODERATION_GET_RECORD_METHOD)
    const blobToken = await jwt(moderator, MODERATION_GET_BLOB_METHOD)

    const recLog = await logsDuring(logger, () => getRecord(uri, recToken))
    expect(recLog.result.status).toBe(200)
    expectNoEntryContains(recLog.entries, [
      uri,
      SPIKE_DID,
      recCid,
      SECRET_TEXT,
      'case-redacted-ref',
    ])
    const recStart = logger.debug.mock.calls.find(
      ([entry, msg]) =>
        msg === 'handling request' &&
        (entry as Record<string, unknown>).method ===
          MODERATION_GET_RECORD_METHOD,
    )
    expect((recStart?.[0] as Record<string, unknown>).params).toEqual({})
    expect(
      logger.debug.mock.calls.filter(
        ([, msg]) => msg === 'moderation record read',
      ),
    ).toEqual([
      [
        { callerDid: moderator.did(), method: MODERATION_GET_RECORD_METHOD },
        'moderation record read',
      ],
    ])

    const spaceUri = `${makeSpaceUri(SERVICE_DID, 'zone.stratos.space.feed', 'bebop-crew')}/${SPIKE_DID}/${POST_COLLECTION}/space-post-1`
    const spaceLog = await logsDuring(logger, () =>
      getRecord(spaceUri, recToken),
    )
    expect(spaceLog.result.status).toBe(400)
    expectNoEntryContains(spaceLog.entries, [
      spaceUri,
      SPIKE_DID,
      'space-post-1',
    ])

    const missingRecLog = await logsDuring(logger, () =>
      getRecord(recordUri('missing-secret-post', MISSING_DID), recToken),
    )
    expect(missingRecLog.result.status).toBe(400)
    expectNoEntryContains(missingRecLog.entries, [
      MISSING_DID,
      'missing-secret-post',
    ])

    const blobLog = await logsDuring(logger, () =>
      getBlob(SPIKE_DID, blobCid, blobToken),
    )
    expect(blobLog.result.status).toBe(200)
    expectNoEntryContains(blobLog.entries, [SPIKE_DID, blobCid])
    const blobStart = logger.debug.mock.calls.find(
      ([entry, msg]) =>
        msg === 'handling request' &&
        (entry as Record<string, unknown>).method ===
          MODERATION_GET_BLOB_METHOD,
    )
    expect((blobStart?.[0] as Record<string, unknown>).params).toEqual({})
    expect(
      logger.debug.mock.calls.filter(
        ([, msg]) => msg === 'moderation blob read',
      ),
    ).toEqual([
      [
        { callerDid: moderator.did(), method: MODERATION_GET_BLOB_METHOD },
        'moderation blob read',
      ],
    ])

    const missingBlobLog = await logsDuring(logger, () =>
      getBlob(MISSING_DID, blobCid, blobToken),
    )
    expect(missingBlobLog.result.status).toBe(400)
    expectNoEntryContains(missingBlobLog.entries, [MISSING_DID, blobCid])
  })

  it('handles missing logger cleanly on getRecord and getBlob', async () => {
    const { cid: blobCid, bytes } = await seedBlob('silent-bebop-blob')
    await seedRecord('silent-session', [CREW_BOUNDARY])
    const captured = new Map<
      string,
      { handler: (ctx: Record<string, unknown>) => Promise<unknown> }
    >()
    const silentCtx = {
      ...ctx,
      logger: undefined,
    } as unknown as AppContext
    registerModerationReadHandlers(
      {
        method: (
          name: string,
          config: {
            handler: (ctx: Record<string, unknown>) => Promise<unknown>
          },
        ) => {
          captured.set(name, config)
        },
      } as never,
      silentCtx,
    )

    const recRes = (await captured.get(MODERATION_GET_RECORD_METHOD)!.handler({
      params: { uri: recordUri('silent-session') },
      auth: {
        credentials: { type: 'moderation-service', did: moderator.did() },
      },
      req: {},
    })) as { body: { uri: string } }
    expect(recRes.body.uri).toBe(recordUri('silent-session'))

    const blobRes = (await captured.get(MODERATION_GET_BLOB_METHOD)!.handler({
      params: { did: SPIKE_DID, cid: blobCid },
      auth: {
        credentials: { type: 'moderation-service', did: moderator.did() },
      },
      req: {},
    })) as { body: Uint8Array }
    expect(blobRes.body).toEqual(bytes)
  })
})
