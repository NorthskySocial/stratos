import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'
import { parseSpaceUri } from '../../../stratos-core/src/spaces/domain.js'

const serviceRequire = createRequire(
  new URL('../../../stratos-service/package.json', import.meta.url),
)
const { Lexicons } = serviceRequire(
  '@atproto/lexicon',
) as typeof import('@atproto/lexicon')
const id = 'zone.stratos.test.spaceReference'
const schema = {
  lexicon: 1 as const,
  id,
  defs: {
    main: {
      type: 'object' as const,
      required: ['space'],
      properties: {
        space: { type: 'string' as const, format: 'space-ref' as const },
      },
    },
  },
}

describe('installed service space-ref validator', () => {
  it('accepts a space-ref schema', () => {
    expect(() => new Lexicons([schema])).not.toThrow()
  })
  it.each([
    ['at:space/did:plc:motoko/zone.stratos.space.feed/general', true],
    ['not a space', false],
    ['at:space/did:plc:motoko/zone.stratos.space.feed', false],
  ])('agrees with runtime parsing for %s', (space, valid) => {
    const lexicons = new Lexicons([schema])
    const input = { space }
    expect(lexicons.validate(id, input).success).toBe(valid)
    expect(input.space).toBe(space)
    expect(parseSpaceUri(space).ok).toBe(valid)
  })
  it('still enforces the declared string type', () => {
    expect(new Lexicons([schema]).validate(id, { space: 42 }).success).toBe(
      false,
    )
  })
})
