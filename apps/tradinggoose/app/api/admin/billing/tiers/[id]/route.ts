import { db } from '@tradinggoose/db'
import { organization, subscription, systemBillingTier } from '@tradinggoose/db/schema'
import { and, count, eq, inArray } from 'drizzle-orm'
import { NextResponse } from 'next/server'
import { isPrivateTierAccessCodeConflict } from '@/lib/admin/billing/access-code'
import { requireAdminBillingUserId } from '@/lib/admin/billing/authorization'
import {
  isBillingTierStripeIdentifierError,
  validateBillingTierStripeCatalog,
  validateBillingTierStripeMutation,
} from '@/lib/admin/billing/stripe-identifiers'
import {
  adminBillingTierMutationSchema,
  toBillingTierMutationValues,
  validateAdminBillingTierInput,
} from '@/lib/admin/billing/tier-mutations'
import { getActiveSubscriptionForReference } from '@/lib/billing/core/subscription'
import {
  ADMIN_BILLING_UNAVAILABLE_ERROR,
  getBillingGateState,
  isBillingEnabledForRuntime,
} from '@/lib/billing/settings'
import { BILLING_ENTITLED_SUBSCRIPTION_STATUSES } from '@/lib/billing/subscriptions/utils'
import {
  switchSubscriptionUsage,
  type UsageMetadata,
  usagePeriodKey,
} from '@/lib/billing/usage-accrual'
import { createLogger } from '@/lib/logs/console/logger'

const logger = createLogger('AdminBillingTierMutationAPI')

export const dynamic = 'force-dynamic'

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const userId = await requireAdminBillingUserId()
    const { stripeConfigured } = await getBillingGateState()
    if (!stripeConfigured) {
      return NextResponse.json({ error: ADMIN_BILLING_UNAVAILABLE_ERROR }, { status: 409 })
    }
    const { id } = await params
    const body = await request.json()
    const parsed = adminBillingTierMutationSchema.safeParse(body)

    if (!parsed.success) {
      return NextResponse.json(
        {
          error: parsed.error.issues[0]?.message ?? 'Invalid billing tier payload',
        },
        { status: 400 }
      )
    }

    const validationError = validateAdminBillingTierInput(parsed.data)
    if (validationError) {
      return NextResponse.json({ error: validationError }, { status: 400 })
    }
    const catalogRevision = await validateBillingTierStripeCatalog({ id, ...parsed.data })
    const deniedResponse = await db.transaction(async (tx) => {
      const existingTier = await validateBillingTierStripeMutation(
        tx,
        { id, ...parsed.data },
        catalogRevision
      )
      if (!existingTier) {
        return NextResponse.json({ error: 'Billing tier not found' }, { status: 404 })
      }

      const [{ count: subscriptionCount }] = await tx
        .select({ count: count() })
        .from(subscription)
        .where(eq(subscription.billingTierId, id))
      const referencedSubscriptionCount = Number(subscriptionCount)
      const billingEnabled = await isBillingEnabledForRuntime(tx)

      if (existingTier.status !== 'draft' && parsed.data.status === 'draft') {
        return NextResponse.json(
          { error: 'Only tiers that have never been activated can be drafts.' },
          { status: 409 }
        )
      }

      if (parsed.data.status === 'archived' && (existingTier.isDefault || parsed.data.isDefault)) {
        return NextResponse.json({ error: 'The default tier cannot be archived' }, { status: 409 })
      }

      if (billingEnabled && existingTier.isDefault && !parsed.data.isDefault) {
        return NextResponse.json(
          {
            error:
              'Disable billing or assign another active default tier before removing the default tier flag.',
          },
          { status: 409 }
        )
      }

      if (billingEnabled && parsed.data.isDefault && parsed.data.status !== 'active') {
        return NextResponse.json(
          { error: 'The default tier must stay active while billing is enabled.' },
          { status: 409 }
        )
      }

      const structuralFields = [
        'ownerType',
        'usageScope',
        'seatMode',
        'seatCount',
        'seatMaximum',
        'monthlyPriceUsd',
        'yearlyPriceUsd',
        'stripeMonthlyPriceId',
        'stripeYearlyPriceId',
        'stripeProductId',
      ] as const
      const changedStructuralField = structuralFields.find((field) => {
        // Outstanding purchases can use any quantity in the published range.
        if (field === 'seatCount' && existingTier.seatMode === 'adjustable')
          return Math.max(parsed.data.seatCount ?? 1, 1) > Math.max(existingTier.seatCount ?? 1, 1)
        if (field === 'seatMaximum')
          return (
            (parsed.data.seatMaximum ?? Number.POSITIVE_INFINITY) <
            (existingTier.seatMaximum ?? Number.POSITIVE_INFINITY)
          )
        const current = existingTier[field]
        if ((field === 'monthlyPriceUsd' || field === 'yearlyPriceUsd') && current !== null)
          return Number(current) !== parsed.data[field]
        return current !== parsed.data[field]
      })

      if (existingTier.status !== 'draft' && changedStructuralField) {
        return NextResponse.json(
          {
            error: `Cannot change ${changedStructuralField} after a tier has been activated. Duplicate the tier and archive the old tier instead.`,
          },
          { status: 409 }
        )
      }

      if (referencedSubscriptionCount > 0) {
        if (
          parsed.data.syncRateLimitPerMinute === null ||
          parsed.data.asyncRateLimitPerMinute === null ||
          parsed.data.apiEndpointRateLimitPerMinute === null
        ) {
          return NextResponse.json(
            { error: 'A tier with subscriptions must keep explicit rate limits configured.' },
            { status: 409 }
          )
        }

        if (parsed.data.includedUsageLimitUsd === null) {
          return NextResponse.json(
            { error: 'A tier with subscriptions must keep an included usage limit configured.' },
            { status: 409 }
          )
        }

        if (parsed.data.storageLimitGb === null) {
          return NextResponse.json(
            { error: 'A tier with subscriptions must keep a storage limit configured.' },
            { status: 409 }
          )
        }

        if (parsed.data.concurrencyLimit === null) {
          return NextResponse.json(
            {
              error:
                'A tier with subscriptions must keep an execution concurrency limit configured.',
            },
            { status: 409 }
          )
        }

        const zeroedExecutionMultipliers = [
          parsed.data.workflowExecutionMultiplier === 0 ? 'workflow execution multiplier' : null,
          parsed.data.functionExecutionMultiplier === 0 ? 'function execution multiplier' : null,
        ].filter((value): value is string => Boolean(value))

        if (zeroedExecutionMultipliers.length > 0) {
          return NextResponse.json(
            {
              error: `A tier with subscriptions cannot set ${zeroedExecutionMultipliers.join(' or ')} to 0. Create a separate free tier if you need zero-cost executions.`,
            },
            { status: 409 }
          )
        }
      }

      const values = toBillingTierMutationValues(parsed.data, userId)
      if (Number(existingTier.includedUsageLimitUsd) !== parsed.data.includedUsageLimitUsd) {
        const affected = await tx
          .select()
          .from(subscription)
          .where(
            and(
              eq(subscription.billingTierId, id),
              inArray(subscription.status, [...BILLING_ENTITLED_SUBSCRIPTION_STATUSES])
            )
          )
        const organizationIds = [
          ...new Set(
            affected
              .filter((sub) => sub.referenceType === 'organization')
              .map((sub) => sub.referenceId)
          ),
        ]
        if (organizationIds.length)
          await tx
            .select()
            .from(organization)
            .where(inArray(organization.id, organizationIds))
            .orderBy(organization.id)
            .for('no key update')
        const locked = affected.length
          ? await tx
              .select()
              .from(subscription)
              .where(
                inArray(
                  subscription.id,
                  affected.map((sub) => sub.id)
                )
              )
              .orderBy(subscription.id)
              .for('update')
          : []
        for (const record of locked) {
          if (!BILLING_ENTITLED_SUBSCRIPTION_STATUSES.some((status) => status === record.status))
            continue
          const current = await getActiveSubscriptionForReference(record, tx)
          if (current?.id !== record.id || current.billingTierId !== id) continue
          const previous = (record.metadata as UsageMetadata | null)?.usageSubscription
          const next = { ...current, tier: { ...existingTier, ...values }, metadata: null }
          if (!previous || usagePeriodKey(previous) === usagePeriodKey(next)) continue
          const metadata = await switchSubscriptionUsage(previous, next, tx)
          await tx
            .update(subscription)
            .set({ metadata: { ...metadata, usageSubscription: next } })
            .where(eq(subscription.id, record.id))
        }
      }

      if (parsed.data.isDefault) {
        await tx.update(systemBillingTier).set({ isDefault: false })
      }

      await tx.update(systemBillingTier).set(values).where(eq(systemBillingTier.id, id))

      return null
    })

    if (deniedResponse) {
      return deniedResponse
    }

    return NextResponse.json({ success: true })
  } catch (error) {
    if (error instanceof Error && error.message === 'UNAUTHORIZED') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    if (error instanceof Error && error.message === 'FORBIDDEN') {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }

    if (isPrivateTierAccessCodeConflict(error)) {
      return NextResponse.json(
        { error: 'Private tier access code is already in use' },
        { status: 409 }
      )
    }

    if (isBillingTierStripeIdentifierError(error)) {
      return NextResponse.json({ error: error.message }, { status: 409 })
    }

    logger.error('Failed to update billing tier', { error })
    return NextResponse.json({ error: 'Failed to update billing tier' }, { status: 500 })
  }
}
