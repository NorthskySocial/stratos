import { describe, expect, it, vi } from 'vitest'
import { XRPCError } from '@atproto/xrpc-server'
import { StratosError } from '@northskysocial/stratos-core'
import {
  handleRoomPost,
  handleRoomPostDelete,
} from '../src/oauth/handlers/room-post.js'
import { buildRoomCatalog } from '../src/oauth/room-catalog.js'
import type { OAuthRoutesConfig } from '../src/oauth/routes.js'

const SHINJI_DID = 'did:plc:shinjiikari'
const ROOM_BOUNDARY = 'did:web:stratos.example/tokyo-3'

function createResponse() {
  const response = { status: vi.fn(), json: vi.fn(), set: vi.fn() }
  response.status.mockReturnValue(response)
  response.set.mockReturnValue(response)
  return response
}

function createConfig(): OAuthRoutesConfig {
  const config = {
    roomCatalog: buildRoomCatalog([
      {
        id: 'tokyo-3',
        boundary: ROOM_BOUNDARY,
        displayName: 'Tokyo-3',
        description: 'Evangelion pilots.',
        available: true,
      },
    ]),
    enrollmentStore: {
      getEnrollment: vi.fn().mockResolvedValue({
        did: SHINJI_DID,
        enrolledAt: '2026-09-03T00:00:00.000Z',
        active: true,
        signingKeyDid: 'did:key:shinji',
      }),
      getBoundaries: vi.fn().mockResolvedValue([ROOM_BOUNDARY]),
    },
    createApprovedRoomPost: vi.fn(),
    deleteApprovedRoomPost: vi.fn(),
  }
  return config as unknown as OAuthRoutesConfig
}

const createRequest = { body: { roomId: 'tokyo-3', text: 'Pilot ready.' } }
const deleteRequest = {
  body: {
    uri: `at://${SHINJI_DID}/zone.stratos.feed.post/1`,
    cid: 'bafy-shinji',
  },
}

describe('room post write errors', () => {
  it('forwards a numeric retry-after from a rate-limited writer', async () => {
    const config = createConfig()
    const limited = Object.assign(
      new XRPCError(429, 'RateLimitExceeded', 'slow down'),
      { retryAfter: 30 },
    )
    vi.mocked(config.createApprovedRoomPost).mockRejectedValue(limited)
    const response = createResponse()

    await handleRoomPost(config, vi.fn().mockResolvedValue(SHINJI_DID))(
      createRequest as never,
      response as never,
    )

    expect(response.set).toHaveBeenCalledWith('Retry-After', '30')
    expect(response.status).toHaveBeenCalledWith(429)
  })

  it('sends no retry-after when the writer gives none', async () => {
    const config = createConfig()
    const limited = Object.assign(
      new XRPCError(429, 'RateLimitExceeded', 'slow down'),
      { retryAfter: 'soon' },
    )
    vi.mocked(config.createApprovedRoomPost).mockRejectedValue(limited)
    const response = createResponse()

    await handleRoomPost(config, vi.fn().mockResolvedValue(SHINJI_DID))(
      createRequest as never,
      response as never,
    )

    expect(response.set).not.toHaveBeenCalled()
  })

  it('falls back to RoomPostRejected for a domain error with an unsafe code', async () => {
    const config = createConfig()
    vi.mocked(config.createApprovedRoomPost).mockRejectedValue(
      new StratosError('internal detail', 'unsafe code!'),
    )
    const response = createResponse()

    await handleRoomPost(config, vi.fn().mockResolvedValue(SHINJI_DID))(
      createRequest as never,
      response as never,
    )

    expect(response.status).toHaveBeenCalledWith(400)
    expect(response.json).toHaveBeenCalledWith({
      error: 'RoomPostRejected',
      message: 'The room post request was rejected',
    })
  })

  it('answers an unexpected delete failure when no logger is configured', async () => {
    const config = createConfig()
    vi.mocked(config.deleteApprovedRoomPost).mockRejectedValue(
      new Error('disk full'),
    )
    const response = createResponse()

    await handleRoomPostDelete(config, vi.fn().mockResolvedValue(SHINJI_DID))(
      deleteRequest as never,
      response as never,
    )

    expect(response.status).toHaveBeenCalledWith(500)
    expect(response.json).toHaveBeenCalledWith({
      error: 'RoomPostDeleteError',
      message: 'Failed to delete room post',
    })
  })
})
