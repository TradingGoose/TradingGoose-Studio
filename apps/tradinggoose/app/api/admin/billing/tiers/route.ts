import { db } from '@tradinggoose/db'
import { systemBillingTier } from '@tradinggoose/db/schema'
import { NextResponse } from 'next/server'
import { requireAdminBillingUserId } from '@/lib/admin/billing/authorization'
import {
  parseBillingTierMutation,
  tierIdentifierConflict,
  validateBillingTierStripeMutation,
} from '@/lib/admin/billing/stripe-identifiers'
import { toBillingTierMutationValues } from '@/lib/admin/billing/tier-mutations'
import { ADMIN_BILLING_UNAVAILABLE_ERROR, getBillingGateState } from '@/lib/billing/settings'
import { createLogger } from '@/lib/logs/console/logger'

const logger = createLogger('AdminBillingTierCreateAPI')

export const dynamic = 'force-dynamic'

export async function POST(request: Request) {
  try {
    const userId = await requireAdminBillingUserId()
    const { stripeConfigured, billingEnabled } = await getBillingGateState()
    if (!stripeConfigured)
      return NextResponse.json({ error: ADMIN_BILLING_UNAVAILABLE_ERROR }, { status: 409 })
    const parsed = await parseBillingTierMutation(request)
    if (typeof parsed === 'string') return NextResponse.json({ error: parsed }, { status: 400 })

    if (billingEnabled && parsed.data.isDefault && parsed.data.status !== 'active') {
      return NextResponse.json(
        { error: 'The default tier must stay active while billing is enabled.' },
        { status: 409 }
      )
    }

    const tierId = `tier_${crypto.randomUUID()}`
    await db.transaction(async (tx) => {
      await validateBillingTierStripeMutation(tx, { id: tierId, ...parsed.data })

      if (parsed.data.isDefault) {
        await tx.update(systemBillingTier).set({ isDefault: false })
      }
      await tx.insert(systemBillingTier).values({
        id: tierId,
        ...toBillingTierMutationValues(parsed.values, userId),
      })
    })

    return NextResponse.json({ success: true, id: tierId }, { status: 201 })
  } catch (error) {
    if (error instanceof Error && error.message === 'UNAUTHORIZED') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    if (error instanceof Error && error.message === 'FORBIDDEN') {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }

    const conflict = tierIdentifierConflict(error)
    if (conflict) return NextResponse.json({ error: conflict }, { status: 409 })

    logger.error('Failed to create billing tier', { error })
    return NextResponse.json({ error: 'Failed to create billing tier' }, { status: 500 })
  }
}
