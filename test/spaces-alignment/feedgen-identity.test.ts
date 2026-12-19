import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'

const identityModuleUrl = pathToFileURL(
  fileURLToPath(
    new URL(
      './atmosphere/stacks/feedgen-ng-local/feedgen-identity.mjs',
      import.meta.url,
    ),
  ),
).href

const fromService = createRequire(
  fileURLToPath(new URL('../../stratos-service/package.json', import.meta.url)),
)
const { Secp256k1Keypair } = fromService('@atproto/crypto') as {
  Secp256k1Keypair: {
    import(secret: string): Promise<{ did(): string }>
  }
}

describe('feedgen-identity Node ESM', () => {
  it('derives the exact same did:key as @atproto/crypto Secp256k1Keypair.import', async () => {
    const { secp256k1DidKey } = (await import(identityModuleUrl)) as {
      secp256k1DidKey: (secretHex: string) => string
    }
    const keys = [
      '01'.repeat(32),
      '00'.repeat(31) + '01',
      'ab'.repeat(32),
      randomBytes(32).toString('hex'),
      randomBytes(32).toString('hex'),
    ]
    for (const secretHex of keys) {
      const expected = (await Secp256k1Keypair.import(secretHex)).did()
      expect(secp256k1DidKey(secretHex)).toBe(expected)
    }
  })

  it('rejects malformed signing key hex', async () => {
    const { secp256k1DidKey } = (await import(identityModuleUrl)) as {
      secp256k1DidKey: (secretHex: string) => string
    }
    expect(() => secp256k1DidKey('not-hex')).toThrow(
      'Invalid secp256k1 private key hex',
    )
    expect(() => secp256k1DidKey('01'.repeat(31))).toThrow(
      'Invalid secp256k1 private key hex',
    )
  })
})
