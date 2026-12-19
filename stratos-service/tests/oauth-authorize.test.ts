import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Request } from 'express'
import { handleAuthorize } from '../src/oauth/handlers/authorize.js'
import { buildOAuthScope } from '../src/oauth'
import { buildRoomCatalog } from '../src/oauth/room-catalog.js'

const SERVICE_DID = 'did:web:stratos.example.com'
const OAUTH_SCOPE = buildOAuthScope(SERVICE_DID)

const PROOF_REQUIRED =
  'redirect_uri is not declared by a client_id metadata document and its origin is not allow-listed'

const FETCH_FAILED =
  'could not verify redirect_uri against the client_id metadata document'

function selectedRoomRequest(query: Record<string, string>): Request {
  return { query } as unknown as Request
}

function authorizeRequest(query: Record<string, unknown>): Request {
  return { query } as unknown as Request
}

describe('handleAuthorize', () => {
  let mockOauthClient: any
  let mockLogger: any
  let mockFetchRedirectUris: any
  let config: any

  beforeEach(() => {
    mockOauthClient = {
      authorize: vi.fn(),
    }
    mockLogger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    }
    mockFetchRedirectUris = vi.fn()
    config = {
      oauthClient: mockOauthClient,
      logger: mockLogger,
      baseUrl: 'http://localhost:3100',
      allowedRedirectOrigins: [],
      fetchClientRedirectUris: mockFetchRedirectUris,
      serviceDid: SERVICE_DID,
    }
  })

  const makeRes = (): any => ({
    cookie: vi.fn(),
    redirect: vi.fn(),
    status: vi.fn().mockReturnThis(),
    json: vi.fn(),
  })

  it('returns 400 if handle is missing', async () => {
    const handler = handleAuthorize(config)
    const req: any = { query: {} }
    const res: any = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    }

    await handler(req, res)

    expect(res.status).toHaveBeenCalledWith(400)
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: 'InvalidRequest',
        message: 'Handle parameter required',
      }),
    )
  })

  it('redirects to auth URL on success', async () => {
    const authUrl = new URL('https://pds.example.com/oauth/authorize?state=abc')
    mockOauthClient.authorize.mockResolvedValue(authUrl)

    const handler = handleAuthorize(config)
    const req: any = { query: { handle: 'alice.test' } }
    const res: any = {
      redirect: vi.fn(),
    }

    await handler(req, res)

    expect(mockOauthClient.authorize).toHaveBeenCalledWith('alice.test', {
      scope: OAUTH_SCOPE,
      state: undefined,
    })
    expect(res.redirect).toHaveBeenCalledWith(authUrl.toString())
  })

  describe('selected-room enrollment', () => {
    beforeEach(() => {
      config.roomCatalog = buildRoomCatalog([
        {
          id: 'bebop',
          boundary: 'did:web:stratos.example/bebop',
          displayName: 'Bebop',
          description: 'See you, space cowboy.',
          available: true,
        },
        {
          id: 'maintenance',
          boundary: 'did:web:stratos.example/maintenance',
          displayName: 'Maintenance',
          description: 'Temporarily unavailable.',
          available: false,
        },
      ])
      config.allowedRedirectOrigins = ['https://clubhouse.example']
    })

    it('keeps generic clients on the default path and rejects invalid rooms', async () => {
      const handler = handleAuthorize(config)
      const authUrl = new URL(
        'https://pds.example.com/oauth/authorize?state=abc',
      )
      mockOauthClient.authorize.mockResolvedValue(authUrl)
      const res = makeRes()
      await handler(
        selectedRoomRequest({
          handle: 'faye.test',
          redirect_uri: 'https://clubhouse.example/',
        }),
        res,
      )
      expect(res.status).not.toHaveBeenCalled()
      expect(mockOauthClient.authorize).toHaveBeenCalledWith('faye.test', {
        scope: OAUTH_SCOPE,
        state: 'https://clubhouse.example/',
      })
      expect(res.redirect).toHaveBeenCalledWith(authUrl.toString())

      mockOauthClient.authorize.mockClear()
      const unknown = makeRes()
      await handler(
        selectedRoomRequest({
          handle: 'faye.test',
          room: 'sybil',
          redirect_uri: 'https://clubhouse.example/',
        }),
        unknown,
      )
      expect(unknown.status).toHaveBeenCalledWith(400)
      expect(mockOauthClient.authorize).not.toHaveBeenCalled()

      const unavailable = makeRes()
      await handler(
        selectedRoomRequest({
          handle: 'faye.test',
          room: 'maintenance',
          redirect_uri: 'https://clubhouse.example/',
        }),
        unavailable,
      )
      expect(unavailable.status).toHaveBeenCalledWith(400)
      expect(mockOauthClient.authorize).not.toHaveBeenCalled()
    })

    it('rejects a selected room without redirect_uri before authorizing', async () => {
      const handler = handleAuthorize(config)
      const res = makeRes()

      await handler(
        selectedRoomRequest({
          handle: 'faye.test',
          room: 'bebop',
        }),
        res,
      )

      expect(res.status).toHaveBeenCalledWith(400)
      expect(res.json).toHaveBeenCalledWith({
        error: 'InvalidRequest',
        message: 'redirect_uri parameter required for room enrollment',
      })
      expect(mockOauthClient.authorize).not.toHaveBeenCalled()
    })

    it('stores only the canonical selected room with the verified redirect', async () => {
      const authUrl = new URL(
        'https://pds.example.com/oauth/authorize?state=abc',
      )
      mockOauthClient.authorize.mockResolvedValue(authUrl)

      await handleAuthorize(config)(
        selectedRoomRequest({
          handle: 'faye.test',
          room: 'bebop',
          redirect_uri: 'https://clubhouse.example/after-oauth',
        }),
        makeRes(),
      )

      const state = mockOauthClient.authorize.mock.calls[0][1].state
      expect(JSON.parse(state)).toEqual({
        kind: 'stratos-room-enrollment-v1',
        roomId: 'bebop',
        boundary: 'did:web:stratos.example/bebop',
        redirectTo: 'https://clubhouse.example/after-oauth',
      })
    })

    it('accepts a redirect origin declared by client metadata', async () => {
      mockFetchRedirectUris.mockResolvedValue([
        'https://metadata-only.example/',
      ])
      mockOauthClient.authorize.mockResolvedValue(
        new URL('https://pds.example.com/oauth/authorize?state=abc'),
      )
      const res = makeRes()
      await handleAuthorize(config)(
        selectedRoomRequest({
          handle: 'faye.test',
          room: 'bebop',
          redirect_uri: 'https://metadata-only.example/after-oauth',
          client_id: 'https://metadata-only.example/client.json',
        }),
        res,
      )
      expect(res.status).not.toHaveBeenCalled()
      expect(mockFetchRedirectUris).toHaveBeenCalledWith(
        'https://metadata-only.example/client.json',
      )
      expect(mockOauthClient.authorize).toHaveBeenCalled()
    })
  })

  it('carries an allow-listed target in the OAuth state, not a cookie', async () => {
    config.allowedRedirectOrigins = ['https://app.example']
    const authUrl = new URL('https://pds.example.com/oauth/authorize?state=abc')
    mockOauthClient.authorize.mockResolvedValue(authUrl)

    const handler = handleAuthorize(config)
    const req: any = {
      query: { handle: 'alice.test', redirect_uri: 'https://app.example/' },
    }
    const res = makeRes()

    await handler(req, res)

    expect(mockOauthClient.authorize).toHaveBeenCalledWith('alice.test', {
      scope: OAUTH_SCOPE,
      state: 'https://app.example/',
    })
    expect(res.cookie).not.toHaveBeenCalled()
    expect(res.redirect).toHaveBeenCalledWith(authUrl.toString())
    expect(res.status).not.toHaveBeenCalled()
  })

  it('rejects an unproved redirect_uri and names the fix', async () => {
    config.allowedRedirectOrigins = ['https://app.example']

    const handler = handleAuthorize(config)
    const req: any = {
      query: { handle: 'alice.test', redirect_uri: 'https://evil.example/' },
    }
    const res: any = {
      cookie: vi.fn(),
      redirect: vi.fn(),
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    }

    await handler(req, res)

    expect(res.status).toHaveBeenCalledWith(400)
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: 'InvalidRequest',
        message: PROOF_REQUIRED,
        hint: expect.stringContaining('client_id'),
      }),
    )
    expect(mockLogger.warn).toHaveBeenCalledWith(
      { clientId: undefined, message: PROOF_REQUIRED },
      'rejected enrollment redirect_uri',
    )
    expect(res.cookie).not.toHaveBeenCalled()
    expect(mockOauthClient.authorize).not.toHaveBeenCalled()
  })

  it('rejects an unproved redirect_uri when no logger is configured', async () => {
    config.logger = undefined

    const handler = handleAuthorize(config)
    const req: any = {
      query: { handle: 'alice.test', redirect_uri: 'https://evil.example/' },
    }
    const res = makeRes()

    await handler(req, res)

    expect(res.status).toHaveBeenCalledWith(400)
    expect(res.cookie).not.toHaveBeenCalled()
    expect(mockOauthClient.authorize).not.toHaveBeenCalled()
  })

  it('accepts a redirect_uri declared by the client_id document', async () => {
    mockFetchRedirectUris.mockResolvedValue(['https://app.example/'])
    const authUrl = new URL('https://pds.example.com/oauth/authorize?state=abc')
    mockOauthClient.authorize.mockResolvedValue(authUrl)

    const handler = handleAuthorize(config)
    const req: any = {
      query: {
        handle: 'motoko.test',
        redirect_uri: 'https://app.example/enrolled',
        client_id: 'https://app.example/client-metadata.json',
      },
    }
    const res = makeRes()

    await handler(req, res)

    expect(mockFetchRedirectUris).toHaveBeenCalledWith(
      'https://app.example/client-metadata.json',
    )
    expect(mockOauthClient.authorize).toHaveBeenCalledWith('motoko.test', {
      scope: OAUTH_SCOPE,
      state: 'https://app.example/enrolled',
    })
    expect(res.cookie).not.toHaveBeenCalled()
    expect(res.status).not.toHaveBeenCalled()
  })

  it('rejects a redirect_uri the client_id document does not declare', async () => {
    mockFetchRedirectUris.mockResolvedValue(['https://app.example/'])

    const handler = handleAuthorize(config)
    const req: any = {
      query: {
        handle: 'motoko.test',
        redirect_uri: 'https://evil.example/',
        client_id: 'https://app.example/client-metadata.json',
      },
    }
    const res = makeRes()

    await handler(req, res)

    expect(res.status).toHaveBeenCalledWith(400)
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'redirect_uri origin is not declared by the client_id',
      }),
    )
    expect(res.cookie).not.toHaveBeenCalled()
    expect(mockOauthClient.authorize).not.toHaveBeenCalled()
  })

  it('keeps the document read failure out of the response and in the log', async () => {
    mockFetchRedirectUris.mockRejectedValue(
      new Error('client metadata document returned 403'),
    )

    const handler = handleAuthorize(config)
    const req: any = {
      query: {
        handle: 'batou.test',
        redirect_uri: 'https://app.example/',
        client_id: 'https://app.example/client-metadata.json',
      },
    }
    const res = makeRes()

    await handler(req, res)

    expect(res.status).toHaveBeenCalledWith(400)
    const body = res.json.mock.calls[0][0]
    expect(body.message).toBe(FETCH_FAILED)
    expect(JSON.stringify(body)).not.toContain('403')

    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        clientId: 'https://app.example/client-metadata.json',
        detail: 'client metadata document returned 403',
      }),
      'rejected enrollment redirect_uri',
    )
    expect(res.cookie).not.toHaveBeenCalled()
    expect(mockOauthClient.authorize).not.toHaveBeenCalled()
  })

  it('reports a non-Error rejection without leaking it to the caller', async () => {
    mockFetchRedirectUris.mockRejectedValue('ECONNREFUSED 10.0.0.5:443')

    const handler = handleAuthorize(config)
    const req: any = {
      query: {
        handle: 'batou.test',
        redirect_uri: 'https://app.example/',
        client_id: 'https://app.example/client-metadata.json',
      },
    }
    const res = makeRes()

    await handler(req, res)

    const body = res.json.mock.calls[0][0]
    expect(body.message).toBe(FETCH_FAILED)
    expect(JSON.stringify(body)).not.toContain('10.0.0.5')
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ detail: 'ECONNREFUSED 10.0.0.5:443' }),
      'rejected enrollment redirect_uri',
    )
  })

  it('does not read the client_id document for an allow-listed origin', async () => {
    config.allowedRedirectOrigins = ['https://app.example']
    const authUrl = new URL('https://pds.example.com/oauth/authorize?state=abc')
    mockOauthClient.authorize.mockResolvedValue(authUrl)

    const handler = handleAuthorize(config)
    const req: any = {
      query: {
        handle: 'togusa.test',
        redirect_uri: 'https://app.example/',
        client_id: 'https://app.example/client-metadata.json',
      },
    }
    const res = makeRes()

    await handler(req, res)

    expect(mockFetchRedirectUris).not.toHaveBeenCalled()
    expect(res.status).not.toHaveBeenCalled()
  })

  it('rejects every redirect_uri when nothing proves it', async () => {
    const handler = handleAuthorize(config)
    const req: any = {
      query: { handle: 'alice.test', redirect_uri: 'https://app.example/' },
    }
    const res: any = {
      cookie: vi.fn(),
      redirect: vi.fn(),
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    }

    await handler(req, res)

    expect(res.status).toHaveBeenCalledWith(400)
    expect(res.cookie).not.toHaveBeenCalled()
    expect(mockOauthClient.authorize).not.toHaveBeenCalled()
  })

  it('rejects a redirect_uri that is not a parsable URL', async () => {
    config.allowedRedirectOrigins = ['https://app.example']

    const handler = handleAuthorize(config)
    const req: any = {
      query: { handle: 'usagi.test', redirect_uri: 'not-a-url' },
    }
    const res = makeRes()

    await handler(req, res)

    expect(res.status).toHaveBeenCalledWith(400)
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: 'InvalidRequest',
        message: 'Invalid redirect_uri',
      }),
    )
    expect(res.cookie).not.toHaveBeenCalled()
    expect(mockOauthClient.authorize).not.toHaveBeenCalled()
  })

  it('rejects a disallowed scheme even when its origin is allow-listed', async () => {
    config.allowedRedirectOrigins = ['ftp://app.example']

    const handler = handleAuthorize(config)
    const req: any = {
      query: { handle: 'mamoru.test', redirect_uri: 'ftp://app.example/' },
    }
    const res = makeRes()

    await handler(req, res)

    expect(res.status).toHaveBeenCalledWith(400)
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: 'InvalidRequest',
        message: 'redirect_uri must use https',
      }),
    )
    expect(res.cookie).not.toHaveBeenCalled()
    expect(mockOauthClient.authorize).not.toHaveBeenCalled()
  })

  it('accepts an http redirect_uri when the service itself is http', async () => {
    config.allowedRedirectOrigins = ['http://app.example']
    const authUrl = new URL('https://pds.example.com/oauth/authorize?state=abc')
    mockOauthClient.authorize.mockResolvedValue(authUrl)

    const handler = handleAuthorize(config)
    const req: any = {
      query: {
        handle: 'spike-spiegel.test',
        redirect_uri: 'http://app.example/',
      },
    }
    const res = makeRes()

    await handler(req, res)

    expect(mockOauthClient.authorize).toHaveBeenCalledWith(
      'spike-spiegel.test',
      { scope: OAUTH_SCOPE, state: 'http://app.example/' },
    )
    expect(res.status).not.toHaveBeenCalled()
  })

  it('accepts an https redirect_uri when the service is https', async () => {
    config.baseUrl = 'https://stratos.example'
    config.allowedRedirectOrigins = ['https://app.example']
    const authUrl = new URL('https://pds.example.com/oauth/authorize?state=abc')
    mockOauthClient.authorize.mockResolvedValue(authUrl)

    const handler = handleAuthorize(config)
    const req: any = {
      query: {
        handle: 'faye-valentine.test',
        redirect_uri: 'https://app.example/',
      },
    }
    const res = makeRes()

    await handler(req, res)

    expect(mockOauthClient.authorize).toHaveBeenCalledWith(
      'faye-valentine.test',
      { scope: OAUTH_SCOPE, state: 'https://app.example/' },
    )
    expect(res.status).not.toHaveBeenCalled()
  })

  it('rejects an http redirect_uri when the service is https', async () => {
    config.baseUrl = 'https://stratos.example'
    config.allowedRedirectOrigins = ['http://app.example']

    const handler = handleAuthorize(config)
    const req: any = {
      query: {
        handle: 'faye-valentine.test',
        redirect_uri: 'http://app.example/',
      },
    }
    const res = makeRes()

    await handler(req, res)

    expect(res.status).toHaveBeenCalledWith(400)
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'redirect_uri must use https' }),
    )
    expect(res.cookie).not.toHaveBeenCalled()
    expect(mockOauthClient.authorize).not.toHaveBeenCalled()
  })

  it('rejects a loopback redirect_uri when devMode is unset', async () => {
    const handler = handleAuthorize(config)
    const req: any = {
      query: { handle: 'usagi.test', redirect_uri: 'http://localhost:5173/' },
    }
    const res = makeRes()

    await handler(req, res)

    expect(res.status).toHaveBeenCalledWith(400)
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        message: PROOF_REQUIRED,
      }),
    )
    expect(res.cookie).not.toHaveBeenCalled()
    expect(mockOauthClient.authorize).not.toHaveBeenCalled()
  })

  it('accepts a loopback redirect_uri in devMode without an allow-list entry', async () => {
    config.devMode = true
    const authUrl = new URL('https://pds.example.com/oauth/authorize?state=abc')
    mockOauthClient.authorize.mockResolvedValue(authUrl)

    const handler = handleAuthorize(config)
    const req: any = {
      query: { handle: 'usagi.test', redirect_uri: 'http://localhost:5173/' },
    }
    const res = makeRes()

    await handler(req, res)

    expect(mockOauthClient.authorize).toHaveBeenCalledWith('usagi.test', {
      scope: OAUTH_SCOPE,
      state: 'http://localhost:5173/',
    })
    expect(mockFetchRedirectUris).not.toHaveBeenCalled()
    expect(res.status).not.toHaveBeenCalled()
    expect(res.redirect).toHaveBeenCalledWith(authUrl.toString())
  })

  it('returns 400 if authorize fails with a resolution error', async () => {
    mockOauthClient.authorize.mockRejectedValue(
      new Error('Handle resolution failed'),
    )

    const handler = handleAuthorize(config)
    const req: any = { query: { handle: 'alice.test' } }
    const res: any = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    }

    await handler(req, res)

    expect(res.status).toHaveBeenCalledWith(400)
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: 'AuthorizationError',
        message: 'Failed to start authorization flow',
      }),
    )
  })

  it('includes error message in devMode', async () => {
    config.devMode = true
    mockOauthClient.authorize.mockRejectedValue(
      new Error('Handle resolution failed'),
    )

    const handler = handleAuthorize(config)
    const req: any = { query: { handle: 'alice.test' } }
    const res: any = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    }

    await handler(req, res)

    expect(res.status).toHaveBeenCalledWith(400)
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: 'AuthorizationError',
        message: 'Failed to start authorization flow: Handle resolution failed',
      }),
    )
  })

  describe('failure redirects', () => {
    it('redirects with AuthorizationError when oauthClient.authorize fails after redirect_uri verification', async () => {
      config.allowedRedirectOrigins = ['https://bebop.example.test']
      mockOauthClient.authorize.mockRejectedValue(
        new Error('Handle resolution failed for spike.bebop.test'),
      )

      const handler = handleAuthorize(config)
      const req = authorizeRequest({
        handle: 'spike.bebop.test',
        redirect_uri: 'https://bebop.example.test/callback?flow=enroll',
      })
      const res = makeRes()

      await handler(req, res)

      expect(res.status).not.toHaveBeenCalled()
      expect(res.json).not.toHaveBeenCalled()
      expect(res.redirect).toHaveBeenCalledWith(
        'https://bebop.example.test/callback?flow=enroll&stratos_enrolled=false&error=AuthorizationError',
      )
      const redirected = res.redirect.mock.calls[0][0]
      expect(redirected).not.toContain('Handle resolution')
      expect(redirected).not.toContain('spike.bebop.test')
    })

    it('rejects duplicate redirect_uri query parameters with 400 JSON and never redirects', async () => {
      config.allowedRedirectOrigins = ['https://bebop.example.test']
      const handler = handleAuthorize(config)
      const req = authorizeRequest({
        handle: 'faye.bebop.test',
        redirect_uri: [
          'https://bebop.example.test/callback',
          'https://evil.example/steal',
        ],
      })
      const res = makeRes()

      await handler(req, res)

      expect(res.redirect).not.toHaveBeenCalled()
      expect(res.status).toHaveBeenCalledWith(400)
      expect(res.json).toHaveBeenCalledWith({
        error: 'InvalidRequest',
        message: 'redirect_uri parameter must be a single string',
      })
      expect(mockFetchRedirectUris).not.toHaveBeenCalled()
      expect(mockOauthClient.authorize).not.toHaveBeenCalled()
    })

    it('never redirects when redirect_uri is rejected', async () => {
      const handler = handleAuthorize(config)
      const req = authorizeRequest({
        handle: 'jet.bebop.test',
        redirect_uri: 'https://evil.example/callback',
      })
      const res = makeRes()

      await handler(req, res)

      expect(res.redirect).not.toHaveBeenCalled()
      expect(res.status).toHaveBeenCalledWith(400)
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'InvalidRequest' }),
      )
    })

    it('never redirects when handle is missing even if redirect_uri is allow-listed', async () => {
      config.allowedRedirectOrigins = ['https://bebop.example.test']
      const handler = handleAuthorize(config)
      const req = authorizeRequest({
        redirect_uri: 'https://bebop.example.test/callback',
      })
      const res = makeRes()

      await handler(req, res)

      expect(res.redirect).not.toHaveBeenCalled()
      expect(res.status).toHaveBeenCalledWith(400)
      expect(res.json).toHaveBeenCalledWith({
        error: 'InvalidRequest',
        message: 'Handle parameter required',
      })
      expect(mockOauthClient.authorize).not.toHaveBeenCalled()
    })

    it('never redirects when room is invalid even if redirect_uri is allow-listed', async () => {
      config.allowedRedirectOrigins = ['https://bebop.example.test']
      config.roomCatalog = buildRoomCatalog([])
      const handler = handleAuthorize(config)
      const req = authorizeRequest({
        handle: 'ed.bebop.test',
        room: 'unknown-room',
        redirect_uri: 'https://bebop.example.test/callback',
      })
      const res = makeRes()

      await handler(req, res)

      expect(res.redirect).not.toHaveBeenCalled()
      expect(res.status).toHaveBeenCalledWith(400)
      expect(res.json).toHaveBeenCalledWith({
        error: 'InvalidRequest',
        message: 'Unknown or unavailable room',
      })
    })

    it('never redirects when refreshBoundaryConfiguration throws before redirect_uri verification', async () => {
      config.allowedRedirectOrigins = ['https://bebop.example.test']
      config.refreshBoundaryConfiguration = vi
        .fn()
        .mockRejectedValue(new Error('boundary refresh unavailable'))
      const handler = handleAuthorize(config)
      const req = authorizeRequest({
        handle: 'ein.bebop.test',
        redirect_uri: 'https://bebop.example.test/callback',
      })
      const res = makeRes()

      await handler(req, res)

      expect(res.redirect).not.toHaveBeenCalled()
      expect(res.status).toHaveBeenCalledWith(500)
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'AuthorizationError' }),
      )
      expect(mockOauthClient.authorize).not.toHaveBeenCalled()
    })
  })
})
