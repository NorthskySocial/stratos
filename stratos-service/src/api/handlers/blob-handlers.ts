import { AppContext } from '../../context-types.js'
import { InvalidRequestError } from '@atproto/xrpc-server'
import { collectStream, createXrpcHandler } from '../util.js'
import { parseCid } from '@northskysocial/stratos-core'
import { HANDLER_METHOD } from '../handlers'

/**
 * Get blob handler for the Stratos service.
 *
 * @param ctx - Application Context
 * @returns XRPC handler for getting a blob
 */
export const getBlobHandler = (ctx: AppContext) =>
  createXrpcHandler(ctx, HANDLER_METHOD.STRATOS_GET_BLOB, {
    requireAuth: false,
    handler: async ({ params, auth, did: tokenDid }) => {
      const did = params.did as string
      const cidStr = params.cid as string

      if (!did) {
        throw new InvalidRequestError('did is required')
      }
      if (!cidStr) {
        throw new InvalidRequestError('cid is required')
      }

      const cid = parseCid(cidStr)
      const viewerDid = tokenDid ?? auth?.credentials?.did ?? null

      // Check access
      const hasAccess = await ctx.blobAuth.canAccessBlob(viewerDid, did, cid)
      if (!hasAccess) {
        // According to ATProto spec, if it's private and we don't have access, we might want to return 404 or 403.
        // Stratos usually returns 403 for boundary blocks.
        throw new InvalidRequestError(
          'Access denied to blob due to boundary restrictions',
          'BlobBlocked',
        )
      }

      const exists = await ctx.actorStore.exists(did)
      if (!exists) {
        throw new InvalidRequestError('Could not find repo', 'RepoNotFound')
      }

      const blob = await ctx.actorStore.read(did, async (store) => {
        const result = await store.blob.getBlob(cid)
        if (!result) return null

        return {
          metadata: {
            mimeType: result.mimeType,
            size: result.size,
          },
          stream: result.stream,
        }
      })

      if (!blob) {
        throw new InvalidRequestError('Blob not found', 'BlobNotFound')
      }

      const body = await collectStream(blob.stream)

      return {
        encoding: blob.metadata.mimeType ?? 'application/octet-stream',
        body: body,
      }
    },
  })
