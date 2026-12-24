import { setTimeout as delay } from 'node:timers/promises'
import { organizationAdmissionDb } from '@tradinggoose/db'
import { sql } from 'drizzle-orm'

export type OrganizationTransaction = Parameters<
  Parameters<typeof organizationAdmissionDb.transaction>[0]
>[0]

export const ORGANIZATION_MEMBERSHIP_LIMIT = 50

// Creation and profile edits must claim the same slug before Better Auth checks availability.
const USER_MEMBERSHIP_LOCK = 1_910_620_201
const ORGANIZATION_ADMISSION_LOCK = 1_910_620_202
const ORGANIZATION_SLUG_LOCK = 1_910_620_204

let activeWrites = 0
const waitingWrites: Array<() => void> = []

export async function withSubscriptionAdmission<T>(
  target: { userId?: string; organizationId?: string },
  write: (tx: OrganizationTransaction) => Promise<T>
) {
  // Reserve two admission connections while Checkout and membership changes wait on Stripe.
  if (activeWrites >= organizationAdmissionDb.$client.options.max - 2) {
    await new Promise<void>((resolve) => waitingWrites.push(resolve))
  } else {
    activeWrites++
  }
  try {
    return await withOrganizationAdmission(target, write)
  } finally {
    const next = waitingWrites.shift()
    if (next) next()
    else activeWrites--
  }
}

export async function withOrganizationAdmission<T>(
  target: { userId?: string; organizationId?: string; slug?: string },
  admit: (tx: OrganizationTransaction) => Promise<T>
) {
  const locks = [
    [USER_MEMBERSHIP_LOCK, target.userId],
    [ORGANIZATION_ADMISSION_LOCK, target.organizationId],
    [ORGANIZATION_SLUG_LOCK, target.slug],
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
