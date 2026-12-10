import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import * as schema from './schema'

export * from './schema'

const connectionString = process.env.DATABASE_URL!
if (!connectionString) {
  throw new Error('Missing DATABASE_URL environment variable')
}

const createDatabase = (max: number) =>
  drizzle(
    postgres(connectionString, {
      prepare: false,
      idle_timeout: 20,
      connect_timeout: 30,
      max,
      onnotice: () => {},
    }),
    { schema }
  )

// Admission waiters must leave connections available for native Customer persistence.
export const db = createDatabase(20)
export const organizationAdmissionDb = createDatabase(10)
