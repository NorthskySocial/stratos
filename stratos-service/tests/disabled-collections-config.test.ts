import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  envToConfig,
  parseDisabledCollections,
  parseEnv,
} from '../src/config.js'

const BASE_ENV: Record<string, string> = {
  STRATOS_SERVICE_DID: 'did:web:bebop.space',
  STRATOS_PUBLIC_URL: 'https://bebop.space',
  STRATOS_ALLOWED_DOMAINS: 'engineering,general',
}

describe('STRATOS_DISABLED_COLLECTIONS configuration', () => {
  let saved: NodeJS.ProcessEnv

  beforeEach(() => {
    saved = { ...process.env }
  })

  afterEach(() => {
    process.env = saved
  })

  function setEnv(overrides: Record<string, string>): void {
    process.env = { ...BASE_ENV, ...overrides } as NodeJS.ProcessEnv
  }

  it('defaults to an empty disabledCollections list when unset', () => {
    setEnv({})

    expect(envToConfig(parseEnv()).stratos.disabledCollections).toEqual([])
  })

  it('treats empty strings and trailing commas as empty', () => {
    setEnv({ STRATOS_DISABLED_COLLECTIONS: ' , , ' })

    expect(envToConfig(parseEnv()).stratos.disabledCollections).toEqual([])
  })

  it('accepts app.bsky.feed.repost and ignores trailing commas', () => {
    setEnv({ STRATOS_DISABLED_COLLECTIONS: ' app.bsky.feed.repost , ' })

    expect(envToConfig(parseEnv()).stratos.disabledCollections).toEqual([
      'app.bsky.feed.repost',
    ])
  })

  it('accepts multiple valid non-post collections and deduplicates them', () => {
    setEnv({
      STRATOS_DISABLED_COLLECTIONS:
        'app.bsky.feed.repost, app.bsky.feed.like, app.bsky.feed.repost',
    })

    expect(envToConfig(parseEnv()).stratos.disabledCollections).toEqual([
      'app.bsky.feed.repost',
      'app.bsky.feed.like',
    ])
  })

  it('rejects zone.stratos.feed.post with a clear startup error', () => {
    setEnv({ STRATOS_DISABLED_COLLECTIONS: 'zone.stratos.feed.post' })

    expect(() => envToConfig(parseEnv())).toThrow(
      'zone.stratos.feed.post cannot be disabled',
    )
  })

  it('rejects unknown NSIDs and lists disableable collections', () => {
    setEnv({ STRATOS_DISABLED_COLLECTIONS: 'app.bsky.feed.post' })

    expect(() => envToConfig(parseEnv())).toThrow(
      'STRATOS_DISABLED_COLLECTIONS contains unknown collection "app.bsky.feed.post". Disableable collections: app.bsky.feed.like, app.bsky.feed.repost',
    )
  })

  it('deduplicates direct parseDisabledCollections inputs', () => {
    expect(
      parseDisabledCollections([
        'app.bsky.feed.repost',
        'app.bsky.feed.repost',
      ]),
    ).toEqual(['app.bsky.feed.repost'])
  })
})
