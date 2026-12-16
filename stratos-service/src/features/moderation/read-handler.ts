import { InvalidRequestError } from '@atproto/xrpc-server'
import {
  parseCid,
  parseLabelSubject,
  RECORD_SUBJECT_TYPE,
  type ParsedLabelSubject,
} from '@northskysocial/stratos-core'
import type { AppContext } from '../../context-types.js'
import type { XrpcServerInternal } from '../../api/types.js'
import { createXrpcHandler } from '../../api/util.js'

export const MODERATION_GET_RECORD_METHOD = 'zone.stratos.moderation.getRecord'
export const MODERATION_GET_BLOB_METHOD = 'zone.stratos.moderation.getBlob'

interface GetRecordParams {
  uri: string
}

interface GetBlobParams {
  did: string
  cid: string
}

async function collectStream(
  stream: AsyncIterable<Uint8Array>,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  for await (const chunk of stream) {
    chunks.push(chunk)
  }
  const totalLength = chunks.reduce((acc, chunk) => acc + chunk.length, 0)
  const result = new Uint8Array(totalLength)
  let offset = 0
  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.length
  }
  return result
}

/**
 * Registers authoritative moderation read endpoints (`getRecord` and `getBlob`).
 * Both bind `moderationService` auth only and never log URIs, DIDs, CIDs, or contents.
 */
export function registerModerationReadHandlers(
  xrpc: XrpcServerInternal,
  ctx: AppContext,
): void {
  xrpc.method(MODERATION_GET_RECORD_METHOD, {
    type: 'query',
    auth: ctx.authVerifier.moderationService,
    handler: createXrpcHandler<unknown, GetRecordParams>(
      ctx,
      MODERATION_GET_RECORD_METHOD,
      {
        handler: async ({ params, did }) => {
          const parsed = parseLabelSubject({
            $type: RECORD_SUBJECT_TYPE,
            uri: params.uri,
          })
          if (!parsed.ok) {
            throw new InvalidRequestError('Invalid record URI')
          }
          if (parsed.value.kind === 'space-record') {
            throw new InvalidRequestError(
              'PDS-hosted space records are read from the feed generator',
              'UnsupportedCustody',
            )
          }

          // RECORD_SUBJECT_TYPE never produces an 'account' subject.
          const { authorDid, uri } = parsed.value as Extract<
            ParsedLabelSubject,
            { kind: 'hosted-record' }
          >
          if (!(await ctx.actorStore.exists(authorDid))) {
            throw new InvalidRequestError('Record not found', 'RecordNotFound')
          }

          const found = await ctx.actorStore.read(authorDid, async (store) => {
            const record = await store.record.getRecord(uri, null, true)
            if (!record) return null
            const boundaries = await store.record.getRecordBoundaries(uri)
            return { record, boundaries }
          })

          if (!found) {
            throw new InvalidRequestError('Record not found', 'RecordNotFound')
          }

          ctx.logger?.debug(
            { callerDid: did, method: MODERATION_GET_RECORD_METHOD },
            'moderation record read',
          )

          return {
            encoding: 'application/json',
            headers: {
              'cache-control': 'private, no-store',
              vary: 'Authorization',
            },
            body: {
              uri: found.record.uri,
              cid: found.record.cid,
              value: found.record.value,
              boundaries: found.boundaries,
              indexedAt: found.record.indexedAt,
              takenDown: Boolean(found.record.takedownRef),
              ...(found.record.takedownRef
                ? { takedownRef: found.record.takedownRef }
                : {}),
            },
          }
        },
      },
    ),
  })

  xrpc.method(MODERATION_GET_BLOB_METHOD, {
    type: 'query',
    auth: ctx.authVerifier.moderationService,
    handler: createXrpcHandler<unknown, GetBlobParams>(
      ctx,
      MODERATION_GET_BLOB_METHOD,
      {
        handler: async ({ params, did }) => {
          let cid: ReturnType<typeof parseCid>
          try {
            cid = parseCid(params.cid)
          } catch {
            throw new InvalidRequestError('Invalid CID')
          }

          if (!(await ctx.actorStore.exists(params.did))) {
            throw new InvalidRequestError('Could not find repo', 'RepoNotFound')
          }

          const blob = await ctx.actorStore.read(params.did, async (store) => {
            const result = await store.blob.getBlob(cid)
            if (!result) return null
            return {
              mimeType: result.mimeType,
              stream: result.stream,
            }
          })

          if (!blob) {
            throw new InvalidRequestError('Blob not found', 'BlobNotFound')
          }

          const body = await collectStream(blob.stream)

          ctx.logger?.debug(
            { callerDid: did, method: MODERATION_GET_BLOB_METHOD },
            'moderation blob read',
          )

          return {
            encoding: blob.mimeType ?? 'application/octet-stream',
            headers: {
              'cache-control': 'private, no-store',
              vary: 'Authorization',
              'x-content-type-options': 'nosniff',
            },
            body,
          }
        },
      },
    ),
  })
}
