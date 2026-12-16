import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  buildCollectionScope,
  buildStratosScopes,
  createServiceFetchHandler,
  findEnrollmentByService,
  getEnrollmentByServiceDid,
  resolveServiceUrl,
  resolveRepositoryTarget,
  STRATOS_SCOPES,
} from '../src'

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

const MOCK_SIG = new Uint8Array([0xde, 0xad, 0xbe, 0xef])
const MOCK_SIG_B64 = btoa(String.fromCharCode(...MOCK_SIG))
const MOCK_USER_KEY = 'did:key:zDnaeUserSigningKey123'
const MOCK_SERVICE_KEY = 'did:key:zDnaeServiceKey456'

const mockEnrollmentRecord = (valueOverrides?: Record<string, unknown>) => ({
  uri: 'at://did:plc:test123/zone.stratos.actor.enrollment/did:web:stratos.example.com',
  cid: 'bafytest',
  value: {
    service: 'https://stratos.example.com',
    boundaries: [{ value: 'cosplayers' }],
    signingKey: MOCK_USER_KEY,
    attestation: {
      sig: { $bytes: MOCK_SIG_B64 },
      signingKey: MOCK_SERVICE_KEY,
    },
    createdAt: '2025-01-01T00:00:00Z',
    ...valueOverrides,
  },
})

const mockGetRecordResponse = (value: unknown) => ({
  uri: 'at://did:plc:test123/zone.stratos.actor.enrollment/did:web:stratos.example.com',
  value,
})

describe('discovery', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('returns enrollment when record exists', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(mockGetRecordResponse(mockEnrollmentRecord().value)),
    )

    const result = await getEnrollmentByServiceDid(
      'did:plc:test123',
      'https://pds.example.com',
      'did:web:stratos.example.com',
    )

    expect(result).toEqual({
      service: 'https://stratos.example.com',
      custody: 'stratos',
      boundaries: [{ value: 'cosplayers' }],
      signingKey: MOCK_USER_KEY,
      attestation: { sig: MOCK_SIG, signingKey: MOCK_SERVICE_KEY },
      createdAt: '2025-01-01T00:00:00Z',
      rkey: 'did:web:stratos.example.com',
    })
    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining('com.atproto.repo.getRecord'),
      expect.anything(),
    )
  })

  it('returns null when enrollment record does not exist', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({}, 404))

    const result = await getEnrollmentByServiceDid(
      'did:plc:test123',
      'https://pds.example.com',
      'did:web:stratos.example.com',
    )
    expect(result).toBeNull()
  })

  it('returns null when record has invalid shape', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(mockGetRecordResponse({ invalid: true })),
    )

    const result = await getEnrollmentByServiceDid(
      'did:plc:test123',
      'https://pds.example.com',
      'did:web:stratos.example.com',
    )
    expect(result).toBeNull()
  })

  it('normalizes missing boundaries to empty array', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(
        mockGetRecordResponse(
          mockEnrollmentRecord({ boundaries: undefined }).value,
        ),
      ),
    )

    const result = await getEnrollmentByServiceDid(
      'did:plc:test123',
      'https://pds.example.com',
      'did:web:stratos.example.com',
    )
    expect(result?.boundaries).toEqual([])
  })

  it('accepts a FetchHandler instead of a PDS URL', async () => {
    const mockHandler = vi.fn(async () =>
      jsonResponse(mockGetRecordResponse(mockEnrollmentRecord().value)),
    )

    const result = await getEnrollmentByServiceDid(
      'did:plc:test123',
      mockHandler,
      'did:web:stratos.example.com',
    )

    expect(result).toEqual({
      service: 'https://stratos.example.com',
      custody: 'stratos',
      boundaries: [{ value: 'cosplayers' }],
      signingKey: MOCK_USER_KEY,
      attestation: { sig: MOCK_SIG, signingKey: MOCK_SERVICE_KEY },
      createdAt: '2025-01-01T00:00:00Z',
      rkey: 'did:web:stratos.example.com',
    })
    expect(mockHandler).toHaveBeenCalledWith(
      expect.stringContaining('com.atproto.repo.getRecord'),
      expect.anything(),
    )
  })
})

describe('routing', () => {
  describe('createServiceFetchHandler', () => {
    it('routes calls to the target service URL', async () => {
      const mockHandler = vi.fn(async () => new Response('ok'))
      const handler = createServiceFetchHandler(
        mockHandler,
        'https://stratos.example.com',
      )

      await handler.handle('/xrpc/zone.stratos.feed.post', {})

      expect(mockHandler).toHaveBeenCalledWith(
        'https://stratos.example.com/xrpc/zone.stratos.feed.post',
        {},
      )
    })

    it('passes through RequestInit options', async () => {
      const mockHandler = vi.fn(async () => new Response('ok'))
      const handler = createServiceFetchHandler(
        mockHandler,
        'https://stratos.example.com',
      )
      const init: RequestInit = { method: 'POST', body: '{}' }

      await handler.handle('/xrpc/com.atproto.repo.createRecord', init)

      expect(mockHandler).toHaveBeenCalledWith(
        'https://stratos.example.com/xrpc/com.atproto.repo.createRecord',
        init,
      )
    })

    it('handles pathnames with query parameters', async () => {
      const mockHandler = vi.fn(async () => new Response('ok'))
      const handler = createServiceFetchHandler(
        mockHandler,
        'https://stratos.example.com',
      )

      await handler.handle(
        '/xrpc/com.atproto.repo.getRecord?repo=did:plc:test&collection=zone.stratos.feed.post&rkey=abc',
        {},
      )

      expect(mockHandler).toHaveBeenCalledWith(
        'https://stratos.example.com/xrpc/com.atproto.repo.getRecord?repo=did:plc:test&collection=zone.stratos.feed.post&rkey=abc',
        {},
      )
    })
  })

  describe('resolveServiceUrl', () => {
    it('returns enrollment service URL when enrolled', () => {
      const url = resolveServiceUrl(
        { service: 'https://stratos.example.com' },
        'https://pds.example.com',
      )
      expect(url).toBe('https://stratos.example.com')
    })

    it('returns fallback URL when not enrolled', () => {
      const url = resolveServiceUrl(null, 'https://pds.example.com')
      expect(url).toBe('https://pds.example.com')
    })
  })

  describe('resolveRepositoryTarget', () => {
    it('routes Stratos custody only through a live authority endpoint', () => {
      expect(
        resolveRepositoryTarget(
          { custody: 'stratos' },
          { authorityServiceUrl: 'https://stratos.nerv.jp' },
        ),
      ).toEqual({ kind: 'stratos', url: 'https://stratos.nerv.jp' })
      expect(resolveRepositoryTarget({ custody: 'stratos' }, {})).toEqual({
        kind: 'unresolved',
        reason: 'missing-trusted-host',
      })
    })

    it('routes PDS custody through a trusted session or matching authority host', () => {
      expect(
        resolveRepositoryTarget(
          { custody: 'pds' },
          { sessionPdsUrl: 'https://pds.nerv.jp' },
        ),
      ).toEqual({ kind: 'pds', url: 'https://pds.nerv.jp' })
      expect(
        resolveRepositoryTarget(
          { custody: 'pds' },
          {
            authoritativeRepoHost: 'https://pds.nerv.jp',
            sessionPdsUrl: 'https://pds.nerv.jp/',
          },
        ),
      ).toEqual({ kind: 'pds', url: 'https://pds.nerv.jp' })
      expect(
        resolveRepositoryTarget(
          { custody: 'pds' },
          { authoritativeRepoHost: 'https://pds.nerv.jp' },
        ),
      ).toEqual({ kind: 'pds', url: 'https://pds.nerv.jp' })
      expect(
        resolveRepositoryTarget(
          { custody: 'pds' },
          {
            authoritativeRepoHost: 'https://other.nerv.jp',
            sessionPdsUrl: 'https://pds.nerv.jp',
          },
        ),
      ).toEqual({ kind: 'unresolved', reason: 'host-mismatch' })
    })

    it('fails closed without trusted hosts or for unsupported custody', () => {
      expect(resolveRepositoryTarget(null, {})).toEqual({
        kind: 'unresolved',
        reason: 'missing-enrollment',
      })
      expect(
        resolveRepositoryTarget(
          { custody: 'future' },
          { sessionPdsUrl: 'https://pds.nerv.jp' },
        ),
      ).toEqual({ kind: 'unresolved', reason: 'unsupported-custody' })
      expect(resolveRepositoryTarget({ custody: 'pds' }, {})).toEqual({
        kind: 'unresolved',
        reason: 'missing-trusted-host',
      })
      expect(
        resolveRepositoryTarget(
          { custody: 'pds' },
          { sessionPdsUrl: 'http://pds.nerv.jp' },
        ),
      ).toEqual({ kind: 'unresolved', reason: 'invalid-trusted-host' })
      expect(
        resolveRepositoryTarget(
          { custody: 'stratos' },
          { authorityServiceUrl: 'https://evil@stratos.nerv.jp' },
        ),
      ).toEqual({ kind: 'unresolved', reason: 'invalid-trusted-host' })
      expect(
        resolveRepositoryTarget(
          { custody: 'stratos' },
          { authorityServiceUrl: 'https://stratos.nerv.jp/path' },
        ),
      ).toEqual({ kind: 'unresolved', reason: 'invalid-trusted-host' })
      expect(
        resolveRepositoryTarget(
          { custody: 'pds' },
          {
            authoritativeRepoHost: 'https://pds.nerv.jp',
            sessionPdsUrl: 'http://pds.nerv.jp',
          },
        ),
      ).toEqual({ kind: 'unresolved', reason: 'invalid-trusted-host' })
      expect(
        resolveRepositoryTarget(
          { custody: 'stratos' },
          {
            authorityServiceUrl: 'https://stratos.nerv.jp',
            authoritativeRepoHost: 'https://pds.nerv.jp',
            sessionPdsUrl: 'http://pds.nerv.jp',
          },
        ),
      ).toEqual({ kind: 'stratos', url: 'https://stratos.nerv.jp' })
    })
  })

  describe('findEnrollmentByService', () => {
    const makeEnrollment = (service: string, rkey: string) => ({
      service,
      boundaries: [],
      signingKey: MOCK_USER_KEY,
      attestation: { sig: MOCK_SIG, signingKey: MOCK_SERVICE_KEY },
      createdAt: '2025-01-01T00:00:00Z',
      rkey,
    })

    it('finds enrollment matching service URL', () => {
      const enrollments = [
        makeEnrollment('https://stratos-a.example.com', 'rkey1'),
        makeEnrollment('https://stratos-b.example.com', 'rkey2'),
      ]
      const result = findEnrollmentByService(
        enrollments,
        'https://stratos-b.example.com',
      )
      expect(result?.rkey).toBe('rkey2')
    })

    it('matches with trailing slash normalization', () => {
      const enrollments = [
        makeEnrollment('https://stratos.example.com/', 'rkey1'),
      ]
      const result = findEnrollmentByService(
        enrollments,
        'https://stratos.example.com',
      )
      expect(result?.rkey).toBe('rkey1')
    })

    it('returns null when no match', () => {
      const enrollments = [
        makeEnrollment('https://stratos.example.com', 'rkey1'),
      ]
      const result = findEnrollmentByService(
        enrollments,
        'https://other.example.com',
      )
      expect(result).toBeNull()
    })

    it('returns null for empty array', () => {
      const result = findEnrollmentByService([], 'https://stratos.example.com')
      expect(result).toBeNull()
    })
  })
})

describe('scopes', () => {
  it('has correct default scope identifiers', () => {
    expect(STRATOS_SCOPES.enrollment).toBe('zone.stratos.actor.enrollment')
    expect(STRATOS_SCOPES.post).toBe('zone.stratos.feed.post')
  })

  it('builds collection scope with default abilities', () => {
    const scope = buildCollectionScope('zone.stratos.feed.post')
    expect(scope).toBe('repo:zone.stratos.feed.post')
  })

  it('builds collection scope with custom abilities', () => {
    const scope = buildCollectionScope('zone.stratos.feed.post', ['create'])
    expect(scope).toBe('repo:zone.stratos.feed.post?action=create')
  })

  it('builds collection scope with multiple custom abilities', () => {
    const scope = buildCollectionScope('zone.stratos.feed.post', [
      'create',
      'update',
    ])
    expect(scope).toBe(
      'repo:zone.stratos.feed.post?action=create&action=update',
    )
  })

  it('builds full Stratos scope set', () => {
    const scopes = buildStratosScopes()
    expect(scopes).toContain('atproto')
    expect(scopes).toContain('repo:zone.stratos.actor.enrollment')
    expect(scopes).toContain(
      'repo:zone.stratos.feed.post?action=create&action=delete',
    )
    expect(scopes).toContain('rpc:zone.stratos.feedgen.getFeed?aud=*')
    expect(scopes).toContain('rpc:zone.stratos.feedgen.getBlob?aud=*')
    expect(scopes).toContain('rpc:zone.stratos.feedgen.getPosts?aud=*')
    expect(scopes).toContain('rpc:zone.stratos.feedgen.getPostThread?aud=*')
    expect(scopes).toContain('rpc:zone.stratos.feedgen.listNotifications?aud=*')
    expect(STRATOS_SCOPES.getBlob).toBe('zone.stratos.feedgen.getBlob')
    expect(STRATOS_SCOPES.getPosts).toBe('zone.stratos.feedgen.getPosts')
    expect(STRATOS_SCOPES.getPostThread).toBe(
      'zone.stratos.feedgen.getPostThread',
    )
    expect(STRATOS_SCOPES.listNotifications).toBe(
      'zone.stratos.feedgen.listNotifications',
    )
    expect(scopes).not.toContain('transition:generic')
    expect(scopes).not.toContain('transition:chat.bsky')
  })
})
