import { StratosError } from '@northskysocial/stratos-core'
import type { RoomCatalog } from './room-catalog.js'

export interface RoomOAuthState {
  roomId: string
  boundary: string
  redirectTo: string
}

const ROOM_STATE_KIND = 'stratos-room-enrollment-v1'

/**
 * Room state is the only structured state emitted by this service. Generic
 * clients use an opaque string (normally a redirect URI), so only a
 * JSON-shaped state is handed to the strict room-state decoder. This also
 * ensures truncated or otherwise malformed room payloads fail closed.
 */
export function isRoomOAuthStateCandidate(state: string | null): boolean {
  return typeof state === 'string' && state.trimStart().startsWith('{')
}

/** Serialize only values verified before OAuth starts. */
export function encodeRoomOAuthState(state: RoomOAuthState): string {
  return JSON.stringify({ kind: ROOM_STATE_KIND, ...state })
}

/**
 * Parse a JSON room-state payload and verify its `kind` tag without checking
 * the live room catalogue.
 */
function parseRoomStatePayload(
  state: string,
): Record<string, unknown> | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(state)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined
  }
  const value = parsed as Record<string, unknown>
  if (value['kind'] !== ROOM_STATE_KIND) {
    return undefined
  }
  return value
}

/**
 * Recover the verified redirect target from single-use OAuth state, whether
 * generic (`redirect_uri` string) or room-scoped JSON, without re-checking the
 * room catalogue.
 */
export function extractRedirectTargetFromState(
  state: string | null | undefined,
): string | undefined {
  if (typeof state !== 'string' || state.length === 0) return undefined
  if (!isRoomOAuthStateCandidate(state)) return state

  const value = parseRoomStatePayload(state)
  if (!value) return undefined

  const redirectTo = value['redirectTo']
  return typeof redirectTo === 'string' && redirectTo.length > 0
    ? redirectTo
    : undefined
}

/**
 * The OAuth library returns the server-stored state once and deletes it. Still
 * validate its shape and the current catalogue so removed rooms fail closed.
 */
export function decodeRoomOAuthState(
  state: string | null,
  catalog: RoomCatalog,
): RoomOAuthState {
  if (typeof state !== 'string') throw new InvalidRoomOAuthStateError()
  const value = parseRoomStatePayload(state)
  if (
    !value ||
    typeof value['roomId'] !== 'string' ||
    typeof value['boundary'] !== 'string' ||
    typeof value['redirectTo'] !== 'string'
  ) {
    throw new InvalidRoomOAuthStateError()
  }
  const room = catalog.get(value['roomId'])
  if (!room || !room.available || room.boundary !== value['boundary']) {
    throw new InvalidRoomOAuthStateError()
  }
  return {
    roomId: value['roomId'],
    boundary: value['boundary'],
    redirectTo: value['redirectTo'],
  }
}

export class InvalidRoomOAuthStateError extends StratosError {
  constructor() {
    super(
      'The room enrollment state is missing, invalid, or no longer available',
      'InvalidRoomOAuthState',
    )
    this.name = 'InvalidRoomOAuthStateError'
  }
}
