import { describe, expect, it, vi } from 'vitest'
import { AuthRequiredError } from '@atproto/xrpc-server'
import { createXrpcHandler } from '../src/api/util.js'
import type { AppContext } from '../src'

const ASUKA_DID = 'did:plc:asukalangley'

function contextWithLogger() {
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }
  return { ctx: { logger } as unknown as AppContext, logger }
}

function callHandler(ctx: AppContext, thrown: unknown) {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const handler = createXrpcHandler(ctx, 'zone.stratos.repo.createRecord', {
    handler: () => Promise.reject(thrown),
  })
  return handler({
    auth: { credentials: { did: ASUKA_DID } },
    input: { body: {} },
    req: {},
  } as never)
}

describe('createXrpcHandler error passthrough', () => {
  it('rethrows an auth error without reporting it as an unexpected failure', async () => {
    const { ctx, logger } = contextWithLogger()
    const thrown = new AuthRequiredError('token expired')

    await expect(callHandler(ctx, thrown)).rejects.toBe(thrown)

    expect(logger.error).not.toHaveBeenCalled()
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ did: ASUKA_DID }),
      'xrpc request rejected',
    )
  })

  it('reports a thrown undefined as an unexpected failure and rethrows it', async () => {
    const { ctx, logger } = contextWithLogger()

    await expect(callHandler(ctx, undefined)).rejects.toBeUndefined()

    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ did: ASUKA_DID, err: 'undefined' }),
      'request failed',
    )
  })

  it('reports a thrown object whose constructor is undefined as an unexpected failure', async () => {
    const { ctx, logger } = contextWithLogger()
    const thrown = { constructor: undefined, toString: () => 'odd' }

    await expect(callHandler(ctx, thrown)).rejects.toBe(thrown)

    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ did: ASUKA_DID }),
      'request failed',
    )
  })
})
