import { randomBytes } from 'node:crypto'
import { PostgreSqlContainer } from '@testcontainers/postgresql'
import postgres from 'postgres'

export interface TestPostgres {
  connectionString: string
  stop: () => Promise<void>
}

/**
 * Gives a suite a Postgres database of its own.
 *
 * STRATOS_TEST_POSTGRES_URL names an admin connection to a running server. The
 * suite then gets a new database on that server, and no container starts.
 * Without the variable, the suite gets its own container.
 */
export async function startTestPostgres(
  container = new PostgreSqlContainer('postgres:19-alpine'),
): Promise<TestPostgres> {
  const adminUrl = process.env.STRATOS_TEST_POSTGRES_URL
  if (adminUrl) return createTestDatabase(adminUrl)

  const started = await container.start()
  return {
    connectionString: started.getConnectionUri(),
    stop: async () => {
      await started.stop()
    },
  }
}

async function createTestDatabase(adminUrl: string): Promise<TestPostgres> {
  const database = `stratos_test_${randomBytes(12).toString('hex')}`
  // Built first, so an unsupported URL fails before it creates a database.
  const connectionString = databaseUrlFor(adminUrl, database)
  await runAdminStatement(adminUrl, `CREATE DATABASE ${database}`)
  return {
    connectionString,
    // FORCE closes open sessions, as a container stop does.
    stop: () =>
      runAdminStatement(adminUrl, `DROP DATABASE ${database} WITH (FORCE)`),
  }
}

/**
 * The admin URL with its database replaced. The driver lets the `dbname` query
 * option override the path, and sends every `database` query option in the
 * startup packet after the path's value, so the rewrite drops both. Other options stay.
 * A URL with several hosts is not supported.
 */
export function databaseUrlFor(adminUrl: string, database: string): string {
  let url: URL
  try {
    url = new URL(adminUrl)
  } catch {
    throw new Error(
      'STRATOS_TEST_POSTGRES_URL must be one postgres:// URL with a single host; a multi-host URL is not supported',
    )
  }
  url.pathname = `/${database}`
  url.searchParams.delete('dbname')
  url.searchParams.delete('database')
  return url.toString()
}

async function runAdminStatement(
  adminUrl: string,
  statement: string,
): Promise<void> {
  const admin = postgres(adminUrl, { max: 1 })
  try {
    await admin.unsafe(statement)
  } finally {
    await admin.end()
  }
}
