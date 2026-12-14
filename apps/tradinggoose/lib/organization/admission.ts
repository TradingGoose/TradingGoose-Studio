import { setTimeout as delay } from 'node:timers/promises'
import { organizationAdmissionDb } from '@tradinggoose/db'
import { sql } from 'drizzle-orm'

export type OrganizationTransaction = Parameters<
  Parameters<typeof organizationAdmissionDb.transaction>[0]
>[0]

// Separate lock namespaces keep the user-then-organization order across all admission paths.
const USER_MEMBERSHIP_LOCK = 1_910_620_201
const ORGANIZATION_SEAT_LOCK = 1_910_620_202

let activeSeatUpdates = 0
const waitingSeatUpdates: Array<() => void> = []

export async function withSeatUpdate<T>(
  organizationId: string,
  update: (tx: OrganizationTransaction) => Promise<T>
) {
  // Keep admission capacity available while seat changes wait on Stripe.
  if (activeSeatUpdates >= organizationAdmissionDb.$client.options.max - 2) {
    await new Promise<void>((resolve) => waitingSeatUpdates.push(resolve))
  } else {
    activeSeatUpdates++
  }
  try {
    return await withOrganizationAdmission({ organizationId }, update)
  } finally {
    const next = waitingSeatUpdates.shift()
    if (next) next()
    else activeSeatUpdates--
  }
}

export async function withOrganizationAdmission<T>(
  target: { userId?: string; organizationId?: string },
  admit: (tx: OrganizationTransaction) => Promise<T>
) {
  const locks = [
    [USER_MEMBERSHIP_LOCK, target.userId],
    [ORGANIZATION_SEAT_LOCK, target.organizationId],
  ] as const
  for (;;) {
    const result = await organizationAdmissionDb.transaction(async (tx) => {
      for (const [namespace, id] of locks) {
        if (!id) continue
        const [lock] = await tx.execute<{ acquired: boolean }>(
          sql`select pg_try_advisory_xact_lock(${namespace}, hashtext(${id})) as acquired`
        )
        if (!lock.acquired) return
      }
      return { value: await admit(tx) }
    })
    if (result) return result.value
    // Release the connection and any earlier lock before waiting. Never retry the writer.
    await delay(100)
  }
}
