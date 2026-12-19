import { beforeEach, describe, expect, it, vi } from 'vitest'

interface MockOAuthClientOptions {
  clientMetadata: {
    scope?: string
    redirect_uris?: string[]
  }
  onSessionDeleted: () => void
  fetch: typeof globalThis.fetch
  handleResolver: string
  plcDirectoryUrl?: string
  allowHttp: boolean
}

let options: MockOAuthClientOptions | null = null
let client = {
  init: vi.fn(),
  signIn: vi.fn(),
  revoke: vi.fn(),
}

vi.mock('@atproto/oauth-client-browser', () => ({
  BrowserOAuthClient: vi.fn(function BrowserOAuthClient(
    nextOptions: MockOAuthClientOptions,
  ) {
    options = nextOptions
    return client
  }),
}))

import {
  buildSpaceWriteScope,
  createBrowserAuth,
  normalizeBrowserBaseUrl,
} from '../src/auth'

describe('createBrowserAuth', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    options = null
    client = {
      init: vi.fn().mockResolvedValue({ session: null }),
      signIn: vi.fn().mockResolvedValue(undefined),
      revoke: vi.fn().mockResolvedValue(undefined),
    }
  })

  function createAuth(
    overrides: Partial<Parameters<typeof createBrowserAuth>[0]> = {},
  ) {
    return createBrowserAuth({
      appName: 'Clubhouse',
      scopes: ['atproto', 'repo:app.bsky.feed.post?action=create'],
      spaceWriteScope: { serviceDid: 'did:web:authority.test' },
      handleResolver: 'https://resolver.test',
      getBaseUrl: () => 'https://clubhouse.test/',
      isLoopback: () => false,
      ...overrides,
    })
  }

  it('builds the canonical, encoded Stratos space scope', () => {
    expect(
      buildSpaceWriteScope({ serviceDid: 'did:web:motoko.test%3A3100' }),
    ).toBe(
      'space:zone.stratos.space.feed?authority=did%3Aweb%3Amotoko.test%253A3100&collection=zone.stratos.feed.post&action=read&action=create',
    )
  })

  describe('exact scope strings', () => {
    const SPACE_AUTHORITY = 'did:plc:bebop'
    const ENCODED_AUTHORITY = 'did%3Aplc%3Abebop'
    const FEED_SPACE_SCOPE_HEAD = `space:zone.stratos.space.feed?authority=${ENCODED_AUTHORITY}&collection=zone.stratos.feed.post`

    it.each([
      {
        who: 'the default call',
        config: { serviceDid: SPACE_AUTHORITY },
        scope: `${FEED_SPACE_SCOPE_HEAD}&action=read&action=create`,
      },
      {
        who: 'the webapp (post, read, create, delete)',
        config: {
          serviceDid: SPACE_AUTHORITY,
          actions: ['read', 'create', 'delete'] as const,
        },
        scope: `${FEED_SPACE_SCOPE_HEAD}&action=read&action=create&action=delete`,
      },
      {
        who: 'Clubhouse (post, read, create, update, delete)',
        config: {
          serviceDid: SPACE_AUTHORITY,
          actions: ['read', 'create', 'update', 'delete'] as const,
        },
        scope: `${FEED_SPACE_SCOPE_HEAD}&action=read&action=create&action=update&action=delete`,
      },
      {
        who: 'the webapp against a did:web authority with a port',
        config: {
          serviceDid: 'did:web:127.0.0.1%3A3100',
          actions: ['read', 'create', 'delete'] as const,
        },
        scope:
          'space:zone.stratos.space.feed?authority=did%3Aweb%3A127.0.0.1%253A3100&collection=zone.stratos.feed.post&action=read&action=create&action=delete',
      },
      {
        who: 'multi-collection webapp (post and like, read, create, delete)',
        config: {
          serviceDid: SPACE_AUTHORITY,
          collections: [
            'zone.stratos.feed.post',
            'app.bsky.feed.like',
          ] as const,
          actions: ['read', 'create', 'delete'] as const,
        },
        scope: `${FEED_SPACE_SCOPE_HEAD}&collection=app.bsky.feed.like&action=read&action=create&action=delete`,
      },
      {
        who: 'empty collections falls back to single collection',
        config: {
          serviceDid: SPACE_AUTHORITY,
          collections: [] as const,
          collection: 'app.bsky.feed.like',
        },
        scope: `space:zone.stratos.space.feed?authority=${ENCODED_AUTHORITY}&collection=app.bsky.feed.like&action=read&action=create`,
      },
    ])('builds $who byte for byte', ({ config, scope }) => {
      expect(buildSpaceWriteScope(config)).toBe(scope)
    })

    it('never names a wildcard collection or a manage operation by itself', () => {
      const scope = buildSpaceWriteScope({
        serviceDid: SPACE_AUTHORITY,
        actions: ['read', 'create', 'update', 'delete'],
      })
      expect(scope).not.toContain('*')
      expect(scope).not.toContain('manage=')
      expect(scope.match(/collection=/g)).toHaveLength(1)
    })

    it('matches space scopes semantically regardless of parameter order', async () => {
      const requested = buildSpaceWriteScope({
        serviceDid: SPACE_AUTHORITY,
        collections: ['zone.stratos.feed.post', 'app.bsky.feed.like'],
        actions: ['read', 'create', 'delete'],
      })
      const reorderedGrant =
        `space:zone.stratos.space.feed?action=delete&collection=app.bsky.feed.like` +
        `&authority=${ENCODED_AUTHORITY}&action=create&collection=zone.stratos.feed.post` +
        `&action=read&collection=app.bsky.feed.repost`
      const session = {
        getTokenInfo: vi
          .fn()
          .mockResolvedValue({ scope: `atproto ${reorderedGrant}` }),
      }
      const auth = createAuth()

      await expect(auth.hasScope(session, requested)).resolves.toBe(true)
      await expect(auth.hasScope(session, 'atproto')).resolves.toBe(true)
      await expect(auth.hasScope(session, 'transition:generic')).resolves.toBe(
        false,
      )
      expect(session.getTokenInfo).toHaveBeenCalledWith(false)
    })

    it('accepts wildcard collection grants and space-wide grants for skey requests', async () => {
      const auth = createAuth()
      const requestedSkey = `${FEED_SPACE_SCOPE_HEAD}&skey=bebop&action=read`
      const spaceWideWildcard = `space:zone.stratos.space.feed?authority=${ENCODED_AUTHORITY}&collection=*&action=read&action=create`

      const session = {
        getTokenInfo: vi.fn().mockResolvedValue({ scope: spaceWideWildcard }),
      }

      await expect(auth.hasScope(session, requestedSkey)).resolves.toBe(true)
      await expect(
        auth.hasScope(session, FEED_SPACE_SCOPE_HEAD + '&action=read'),
      ).resolves.toBe(true)
    })

    it('rejects grants missing a requested collection or action', async () => {
      const auth = createAuth()
      const requestedPostAndLike = buildSpaceWriteScope({
        serviceDid: SPACE_AUTHORITY,
        collections: ['zone.stratos.feed.post', 'app.bsky.feed.like'],
        actions: ['read', 'create', 'delete'],
      })
      const postOnlyGrant = buildSpaceWriteScope({
        serviceDid: SPACE_AUTHORITY,
        collections: ['zone.stratos.feed.post'],
        actions: ['read', 'create', 'delete'],
      })
      const missingDeleteGrant = buildSpaceWriteScope({
        serviceDid: SPACE_AUTHORITY,
        collections: ['zone.stratos.feed.post', 'app.bsky.feed.like'],
        actions: ['read', 'create'],
      })

      await expect(
        auth.hasScope(
          {
            getTokenInfo: vi
              .fn()
              .mockResolvedValue({ scope: `atproto ${postOnlyGrant}` }),
          },
          requestedPostAndLike,
        ),
      ).resolves.toBe(false)

      await expect(
        auth.hasScope(
          {
            getTokenInfo: vi
              .fn()
              .mockResolvedValue({ scope: `atproto ${missingDeleteGrant}` }),
          },
          requestedPostAndLike,
        ),
      ).resolves.toBe(false)
    })

    it('enforces skey narrowing and exact space/authority checks', async () => {
      const auth = createAuth()
      const spaceWide = `${FEED_SPACE_SCOPE_HEAD}&action=read&action=create`
      const skeyGrant = `${FEED_SPACE_SCOPE_HEAD}&skey=bebop&action=read&action=create`
      const skeySession = {
        getTokenInfo: vi.fn().mockResolvedValue({ scope: skeyGrant }),
      }

      await expect(auth.hasScope(skeySession, spaceWide)).resolves.toBe(false)
      await expect(
        auth.hasScope(
          skeySession,
          `${FEED_SPACE_SCOPE_HEAD}&skey=redtail&action=read`,
        ),
      ).resolves.toBe(false)
      await expect(
        auth.hasScope(
          skeySession,
          `${FEED_SPACE_SCOPE_HEAD}&skey=bebop&action=create&action=read`,
        ),
      ).resolves.toBe(true)

      await expect(
        auth.hasScope(
          {
            getTokenInfo: vi.fn().mockResolvedValue({
              scope: `space:zone.stratos.space.other?authority=${ENCODED_AUTHORITY}&collection=zone.stratos.feed.post&action=read`,
            }),
          },
          `${FEED_SPACE_SCOPE_HEAD}&action=read`,
        ),
      ).resolves.toBe(false)

      await expect(
        auth.hasScope(
          {
            getTokenInfo: vi.fn().mockResolvedValue({
              scope: `space:zone.stratos.space.feed?authority=did%3Aplc%3Avicious&collection=zone.stratos.feed.post&action=read`,
            }),
          },
          `${FEED_SPACE_SCOPE_HEAD}&action=read`,
        ),
      ).resolves.toBe(false)
    })

    it('rejects malformed or unknown-parameter space scopes', async () => {
      const auth = createAuth()
      const requested = `${FEED_SPACE_SCOPE_HEAD}&action=read`
      const malformedGrants = [
        'space:zone.stratos.space.feed',
        `other:zone.stratos.space.feed?authority=${ENCODED_AUTHORITY}&collection=zone.stratos.feed.post&action=read`,
        `space:?authority=${ENCODED_AUTHORITY}&collection=zone.stratos.feed.post&action=read`,
        `space:zone.stratos.space.feed?collection=zone.stratos.feed.post&action=read`,
        `space:zone.stratos.space.feed?authority=&collection=zone.stratos.feed.post&action=read`,
        `space:zone.stratos.space.feed?authority=${ENCODED_AUTHORITY}&authority=${ENCODED_AUTHORITY}&collection=zone.stratos.feed.post&action=read`,
        `space:zone.stratos.space.feed?authority=${ENCODED_AUTHORITY}&skey=&collection=zone.stratos.feed.post&action=read`,
        `space:zone.stratos.space.feed?authority=${ENCODED_AUTHORITY}&skey=a&skey=b&collection=zone.stratos.feed.post&action=read`,
        `space:zone.stratos.space.feed?authority=${ENCODED_AUTHORITY}&collection=&collection=zone.stratos.feed.post&action=read`,
        `space:zone.stratos.space.feed?authority=${ENCODED_AUTHORITY}&collection=zone.stratos.feed.post&action=&action=read`,
        `space:zone.stratos.space.feed?authority=${ENCODED_AUTHORITY}&action=read`,
        `space:zone.stratos.space.feed?authority=${ENCODED_AUTHORITY}&collection=zone.stratos.feed.post`,
        `space:zone.stratos.space.feed?authority=${ENCODED_AUTHORITY}&collection=zone.stratos.feed.post&action=read&manage=create`,
      ]

      for (const badGrant of malformedGrants) {
        await expect(
          auth.hasScope(
            {
              getTokenInfo: vi.fn().mockResolvedValue({ scope: badGrant }),
            },
            requested,
          ),
          badGrant,
        ).resolves.toBe(false)
      }

      // Repeated skey on a grant must fail even if either value matches the request.
      for (const badSkeyGrant of [
        `space:zone.stratos.space.feed?authority=${ENCODED_AUTHORITY}&skey=a&skey=b&collection=zone.stratos.feed.post&action=read`,
        `space:zone.stratos.space.feed?authority=${ENCODED_AUTHORITY}&skey=b&skey=a&collection=zone.stratos.feed.post&action=read`,
      ]) {
        await expect(
          auth.hasScope(
            {
              getTokenInfo: vi.fn().mockResolvedValue({ scope: badSkeyGrant }),
            },
            `space:zone.stratos.space.feed?authority=${ENCODED_AUTHORITY}&skey=b&collection=zone.stratos.feed.post&action=read`,
          ),
          badSkeyGrant,
        ).resolves.toBe(false)
      }

      // Requests missing required params must not match grants that also omit them.
      for (const [grant, req] of [
        [
          `space:zone.stratos.space.feed?action=read&collection=zone.stratos.feed.post`,
          `space:zone.stratos.space.feed?collection=zone.stratos.feed.post&action=read`,
        ],
        [
          `space:zone.stratos.space.feed?action=read&authority=${ENCODED_AUTHORITY}`,
          `space:zone.stratos.space.feed?authority=${ENCODED_AUTHORITY}&action=read`,
        ],
        [
          `space:zone.stratos.space.feed?collection=zone.stratos.feed.post&authority=${ENCODED_AUTHORITY}`,
          `space:zone.stratos.space.feed?authority=${ENCODED_AUTHORITY}&collection=zone.stratos.feed.post`,
        ],
      ] as const) {
        await expect(
          auth.hasScope(
            { getTokenInfo: vi.fn().mockResolvedValue({ scope: grant }) },
            req,
          ),
          `${grant} vs ${req}`,
        ).resolves.toBe(false)
      }

      const validSession = {
        getTokenInfo: vi.fn().mockResolvedValue({ scope: requested }),
      }
      await expect(
        auth.hasScope(validSession, 'space:zone.stratos.space.feed'),
      ).resolves.toBe(false)
      await expect(
        auth.hasScope(
          {
            getTokenInfo: vi.fn().mockResolvedValue({
              scope: `space:?authority=${ENCODED_AUTHORITY}&action=read&collection=zone.stratos.feed.post`,
            }),
          },
          `space:?authority=${ENCODED_AUTHORITY}&collection=zone.stratos.feed.post&action=read`,
        ),
      ).resolves.toBe(false)
    })
  })

  it('keeps factory configuration isolated and publishes injected metadata', async () => {
    const auth = createAuth()
    const otherAuth = createAuth({
      appName: 'Other',
      scopes: ['transition:generic'],
    })

    await auth.init()
    const firstOptions = options
    await otherAuth.init()

    expect(auth.scope).toContain(
      'space:zone.stratos.space.feed?authority=did%3Aweb%3Aauthority.test',
    )
    expect(firstOptions).toEqual(
      expect.objectContaining({
        handleResolver: 'https://resolver.test',
        allowHttp: false,
        clientMetadata: expect.objectContaining({
          client_name: 'Clubhouse',
          client_id: 'https://clubhouse.test/client-metadata.json',
          client_uri: 'https://clubhouse.test',
          redirect_uris: ['https://clubhouse.test/'],
          scope: auth.scope,
        }),
      }),
    )
    expect(otherAuth.scope).toContain('transition:generic')
  })

  it('uses loopback metadata and canonicalizes localhost redirects', async () => {
    const auth = createAuth({
      getBaseUrl: () => 'http://localhost:3000',
      isLoopback: () => true,
    })

    await auth.init()

    expect(options).toEqual(
      expect.objectContaining({
        allowHttp: true,
        clientMetadata: expect.objectContaining({
          redirect_uris: ['http://127.0.0.1:3000/'],
        }),
      }),
    )
  })

  it('uses an injected PLC directory for self-contained deployments', async () => {
    const auth = createAuth({ plcDirectoryUrl: 'https://plc.local.test' })
    await auth.init()

    expect(options).toEqual(
      expect.objectContaining({ plcDirectoryUrl: 'https://plc.local.test' }),
    )
  })

  it('routes resolver-origin OAuth requests through the injected proxy', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response())
    const auth = createAuth({
      oauthProxyUrl: 'https://proxy.test/oauth',
      fetch,
    })
    await auth.init()

    await options?.fetch(
      'https://resolver.test/xrpc/com.atproto.identity.resolveHandle?handle=fuu.test',
    )

    expect(fetch).toHaveBeenCalledWith(
      new URL(
        'https://proxy.test/oauth/xrpc/com.atproto.identity.resolveHandle?handle=fuu.test',
      ),
      expect.objectContaining({ method: 'GET' }),
    )
  })

  it('tracks restored and deleted sessions and reports scope lookup status', async () => {
    const session = {
      sub: 'did:plc:akira',
      getTokenInfo: vi
        .fn()
        .mockResolvedValue({ scope: 'atproto scope:granted' }),
    }
    client.init.mockResolvedValue({ session })
    const auth = createAuth()
    const deleted = vi.fn()
    auth.onSessionDeleted(deleted)

    await expect(auth.init()).resolves.toBe(session)
    await auth.signIn('fuu.test')
    expect(client.signIn).toHaveBeenCalledWith(
      'fuu.test',
      expect.objectContaining({ scope: auth.scope }),
    )
    await expect(
      auth.getScopeStatus(session as never, 'scope:granted'),
    ).resolves.toBe('granted')
    await expect(
      auth.getScopeStatus(session as never, 'scope:missing'),
    ).resolves.toBe('missing')
    session.getTokenInfo.mockRejectedValueOnce(new Error('unavailable'))
    await expect(
      auth.getScopeStatus(session as never, 'scope:granted'),
    ).resolves.toBe('unavailable')

    options?.onSessionDeleted()
    expect(auth.getSession()).toBeNull()
    expect(deleted).toHaveBeenCalledOnce()

    await auth.init()
    await auth.signOut()
    expect(client.revoke).toHaveBeenCalledWith('did:plc:akira')
    expect(auth.getSession()).toBeNull()
  })

  it('normalizes base URLs before paths are joined', () => {
    expect(normalizeBrowserBaseUrl('https://clubhouse.test///')).toBe(
      'https://clubhouse.test',
    )
  })
})
