import { createECDH } from 'node:crypto'
import { chmod, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const BASE58_ALPHABET =
  '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'

function encodeBase58Btc(bytes) {
  let leadingZeros = 0
  while (leadingZeros < bytes.length && bytes[leadingZeros] === 0) {
    leadingZeros += 1
  }
  let value =
    bytes.length > 0 ? BigInt(`0x${Buffer.from(bytes).toString('hex')}`) : 0n
  let encoded = ''
  while (value > 0n) {
    const remainder = Number(value % 58n)
    value /= 58n
    encoded = BASE58_ALPHABET[remainder] + encoded
  }
  return '1'.repeat(leadingZeros) + encoded
}

export function secp256k1DidKey(secretHex) {
  if (!/^[0-9a-fA-F]{64}$/.test(secretHex)) {
    throw new Error('Invalid secp256k1 private key hex')
  }
  const curve = createECDH('secp256k1')
  curve.setPrivateKey(Buffer.from(secretHex, 'hex'))
  const compressed = curve.getPublicKey(undefined, 'compressed')
  const multicodec = Buffer.concat([Buffer.from([0xe7, 0x01]), compressed])
  return `did:key:z${encodeBase58Btc(multicodec)}`
}

async function main() {
  const domain = process.env.SANDBOX_DOMAIN
  if (!domain) throw new Error('SANDBOX_DOMAIN is required')
  const feedgenHostLabel = process.env.FEEDGEN_HOST_LABEL ?? 'feedgen'

  const signingKey = (
    await readFile('/run/sandbox-secrets/feedgen-signing-key', 'utf8')
  ).trim()
  const signingKeyDid = secp256k1DidKey(signingKey)
  const feedgenDid = `did:web:${feedgenHostLabel}.${domain}`

  await writeFile(
    '/runtime/feedgen.env',
    `FEEDGEN_PUBLIC_KEY_MULTIBASE=${signingKeyDid.slice('did:key:'.length)}\n`,
  )
  await writeFile(
    '/runtime/service-enrollments.json',
    `${JSON.stringify([
      { did: feedgenDid, boundaries: ['general'], signingKey: signingKeyDid },
    ])}\n`,
  )
  await Promise.all([
    chmod('/runtime/feedgen.env', 0o644),
    chmod('/runtime/service-enrollments.json', 0o644),
  ])
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await main()
}
