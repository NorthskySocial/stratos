import { describe, expect, it, vi } from 'vitest'
import { InvalidRequestError } from '@atproto/xrpc-server'
import { createXrpcHandler } from '../src/api/util.js'
import type { AppContext } from '../src'

const SPIKE_DID = 'did:plc:spikespiegel'

describe('createXrpcHandler error logging', () => {
  it('logs the caller DID and code when a handler throws an XRPC error', async () => {
    const warn = vi.fn()
    const ctx = {
      logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
    } as unknown as AppContext
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const handler = createXrpcHandler(ctx, 'zone.stratos.repo.createRecord', {
      handler: async () => {
        throw new InvalidRequestError('User is not enrolled', 'NotEnrolled')
      },
    })

    await expect(
      handler({
        auth: { credentials: { did: SPIKE_DID } },
        input: { body: {} },
        req: {},
      } as never),
    ).rejects.toThrow('User is not enrolled')

    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ did: SPIKE_DID, code: 'NotEnrolled' }),
      'xrpc request rejected',
    )
  })

  it('rethrows the original XRPC error when no logger is configured', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const thrown = new InvalidRequestError(
      'User is not enrolled',
      'NotEnrolled',
    )
    const handler = createXrpcHandler(
      {} as AppContext,
      'zone.stratos.repo.createRecord',
      {
        handler: async () => {
          throw thrown
        },
      },
    )

    await expect(
      handler({
        auth: { credentials: { did: SPIKE_DID } },
        input: { body: {} },
        req: {},
      } as never),
    ).rejects.toBe(thrown)
  })
})
