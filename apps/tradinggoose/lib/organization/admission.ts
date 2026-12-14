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
  // Leave room for a same-team lock waiter and an unrelated admission while Stripe is slow.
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

export function withOrganizationAdmission<T>(
  target: { userId?: string; organizationId?: string },
  admit: (tx: OrganizationTransaction) => Promise<T>
) {
  return organizationAdmissionDb.transaction(async (tx) => {
    if (target.userId) {
      await tx.execute(
        sql`select pg_advisory_xact_lock(${USER_MEMBERSHIP_LOCK}, hashtext(${target.userId}))`
      )
    }
    if (target.organizationId) {
      await tx.execute(
        sql`select pg_advisory_xact_lock(${ORGANIZATION_SEAT_LOCK}, hashtext(${target.organizationId}))`
      )
    }
    return admit(tx)
  })
}
