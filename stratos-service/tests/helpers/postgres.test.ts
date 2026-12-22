import { describe, expect, it } from 'vitest'
import postgres from 'postgres'
import { databaseUrlFor } from './postgres.js'

// The driver sends `{ database, ...connection }` in the startup packet, so a
// `database` entry in `connection` wins over the path.
function selectedDatabase(url: string): string | null {
  const client = postgres(url, { max: 1 })
  const { database, connection } = client.options
  void client.end()
  return (connection as { database?: string }).database ?? database
}

describe('databaseUrlFor', () => {
  it.each([
    'postgres://u:p@db.example:5432/postgres',
    'postgres://u:p@db.example:5432/postgres?dbname=other',
    'postgres://u:p@db.example:5432/postgres?dbname=other&sslmode=require',
    'postgres://u:p@db.example:5432/postgres?database=other',
    'postgres://u:p@db.example:5432/postgres?database=other&dbname=more',
  ])('makes the driver select the new database for %s', (adminUrl) => {
    const url = databaseUrlFor(adminUrl, 'stratos_test_abc')
    expect(selectedDatabase(url)).toBe('stratos_test_abc')
  })

  it('keeps the other options', () => {
    const url = new URL(
      databaseUrlFor(
        'postgres://u:p@db.example:5432/postgres?dbname=x&sslmode=require',
        'stratos_test_abc',
      ),
    )
    expect(url.searchParams.get('sslmode')).toBe('require')
    expect(url.searchParams.has('dbname')).toBe(false)
    expect(url.searchParams.has('database')).toBe(false)
    expect(url.username).toBe('u')
  })

  it('refuses a multi-host URL with a clear message', () => {
    expect(() =>
      databaseUrlFor('postgres://a:5432,b:5432/postgres', 'stratos_test_abc'),
    ).toThrow(/single host/)
  })
})
