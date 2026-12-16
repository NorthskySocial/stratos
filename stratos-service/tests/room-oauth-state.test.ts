import { describe, expect, it } from 'vitest'
import {
  decodeRoomOAuthState,
  encodeRoomOAuthState,
  extractRedirectTargetFromState,
  InvalidRoomOAuthStateError,
} from '../src/oauth/room-oauth-state.js'
import { buildRoomCatalog } from '../src/oauth/room-catalog.js'

const room = {
  id: 'bebop',
  boundary: 'did:web:stratos.example/nebula',
  displayName: 'Bebop',
  description: 'See you, space cowboy.',
  available: true,
}

const catalog = buildRoomCatalog([room])

describe('room OAuth state', () => {
  it('round-trips only a verified room and redirect', () => {
    const encoded = encodeRoomOAuthState({
      roomId: room.id,
      boundary: room.boundary,
      redirectTo: 'https://clubhouse.example/after-oauth',
    })

    expect(decodeRoomOAuthState(encoded, catalog)).toEqual({
      roomId: room.id,
      boundary: room.boundary,
      redirectTo: 'https://clubhouse.example/after-oauth',
    })
  })

  it.each([
    [null, 'missing'],
    ['not-json', 'malformed'],
    ['null', 'JSON null'],
    ['42', 'JSON primitive'],
    [JSON.stringify({ kind: 'wrong-kind' }), 'wrong kind'],
    [
      JSON.stringify({ kind: 'stratos-room-enrollment-v1', roomId: 'bebop' }),
      'missing fields',
    ],
  ])('rejects %s state (%s)', (state, _description) => {
    expect(() => decodeRoomOAuthState(state, catalog)).toThrow(
      InvalidRoomOAuthStateError,
    )
  })

  it.each([
    [
      JSON.stringify({
        kind: 'wrong-kind',
        roomId: room.id,
        boundary: room.boundary,
        redirectTo: 'https://clubhouse.example/after-oauth',
      }),
      'wrong kind',
    ],
    [
      JSON.stringify({
        kind: 'stratos-room-enrollment-v1',
        roomId: room.id,
        boundary: room.boundary,
        redirectTo: 42,
      }),
      'non-string redirectTo',
    ],
  ])('rejects an otherwise-valid payload with %s', (state, _description) => {
    expect(() => decodeRoomOAuthState(state, catalog)).toThrow(
      InvalidRoomOAuthStateError,
    )
  })

  it('fails closed when a room is removed from the current catalogue', () => {
    const encoded = encodeRoomOAuthState({
      roomId: room.id,
      boundary: room.boundary,
      redirectTo: 'https://clubhouse.example/',
    })
    const removedCatalog = buildRoomCatalog([])

    expect(() => decodeRoomOAuthState(encoded, removedCatalog)).toThrow(
      InvalidRoomOAuthStateError,
    )
  })

  it('fails closed when a catalogue entry changes boundary', () => {
    const encoded = encodeRoomOAuthState({
      roomId: room.id,
      boundary: room.boundary,
      redirectTo: 'https://clubhouse.example/',
    })
    const changedCatalog = buildRoomCatalog([
      { ...room, boundary: 'did:web:stratos.example/changed' },
    ])

    expect(() => decodeRoomOAuthState(encoded, changedCatalog)).toThrow(
      InvalidRoomOAuthStateError,
    )
  })

  it('fails closed when a room becomes unavailable after authorization', () => {
    const encoded = encodeRoomOAuthState({
      roomId: room.id,
      boundary: room.boundary,
      redirectTo: 'https://clubhouse.example/',
    })
    const unavailableCatalog = buildRoomCatalog([{ ...room, available: false }])

    expect(() => decodeRoomOAuthState(encoded, unavailableCatalog)).toThrow(
      InvalidRoomOAuthStateError,
    )
  })

  describe('extractRedirectTargetFromState', () => {
    it('returns a plain verified redirect_uri string unchanged', () => {
      expect(
        extractRedirectTargetFromState('https://bebop.example.test/callback'),
      ).toBe('https://bebop.example.test/callback')
    })

    it('extracts redirectTo from valid room-state JSON even when the room is not checked', () => {
      const encoded = encodeRoomOAuthState({
        roomId: 'removed-room',
        boundary: 'did:web:stratos.example/removed',
        redirectTo: 'https://bebop.example.test/callback',
      })

      expect(extractRedirectTargetFromState(encoded)).toBe(
        'https://bebop.example.test/callback',
      )
    })

    it.each([
      [null, 'null'],
      [undefined, 'undefined'],
      ['', 'empty string'],
      ['{"kind":"stratos-room-enrollment-v1"', 'malformed room JSON'],
      [
        JSON.stringify({
          kind: 'wrong-kind',
          redirectTo: 'https://bebop.example.test/callback',
        }),
        'wrong kind',
      ],
      [
        JSON.stringify({
          kind: 'stratos-room-enrollment-v1',
          redirectTo: '',
        }),
        'empty redirectTo',
      ],
      [
        JSON.stringify({
          kind: 'stratos-room-enrollment-v1',
          redirectTo: 42,
        }),
        'non-string redirectTo',
      ],
      [
        JSON.stringify({
          kind: 'stratos-room-enrollment-v1',
          redirectTo: ['https://bebop.example.test/callback'],
        }),
        'array redirectTo with positive length',
      ],
    ])('returns undefined for %s (%s)', (state, _description) => {
      expect(extractRedirectTargetFromState(state)).toBeUndefined()
    })
  })
})
