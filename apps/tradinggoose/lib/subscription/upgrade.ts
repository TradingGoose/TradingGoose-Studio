import { useCallback } from 'react'
import { isSafeUrlScheme } from '@better-auth/core/utils/url'
import { type QueryKey, useQueryClient } from '@tanstack/react-query'
import { useSession, useSubscription } from '@/lib/auth-client'
import type { PublicBillingTierDisplay } from '@/lib/billing/public-catalog'
import { createLogger } from '@/lib/logs/console/logger'
import { organizationKeys } from '@/hooks/queries/organization'

const logger = createLogger('SubscriptionUpgrade')
export type BillingUpgradeTarget = Pick<
  PublicBillingTierDisplay,
  'id' | 'displayName' | 'ownerType'
>

export function useSubscriptionUpgrade() {
  const { data: session } = useSession()
  const { upgrade } = useSubscription()
  const queryClient = useQueryClient()

  const handleUpgrade = useCallback(
    async (
      targetTier: BillingUpgradeTarget,
      options?: {
        annual?: boolean
        organizationId?: string
        signal?: AbortSignal
      }
    ) => {
      if (options?.signal?.aborted) return
      const team = targetTier.ownerType === 'organization'
      const referenceId = team ? options?.organizationId : session?.user?.id
      if (!referenceId)
        throw new Error(
          team
            ? 'Select the organization whose subscription you want to change.'
            : 'User not authenticated'
        )
      const currentUrl = `${window.location.origin}${window.location.pathname}`
      const { data, error } = await upgrade({
        plan: targetTier.id,
        referenceId,
        customerType: targetTier.ownerType,
        successUrl: currentUrl,
        cancelUrl: currentUrl,
        returnUrl: currentUrl,
        annual: options?.annual,
        ...(team && { disableRedirect: true }),
      })
      if (error) {
        if (options?.signal?.aborted) return
        throw new Error(`Failed to upgrade ${targetTier.displayName}: ${error.message}`)
      }
      if (!team) return

      const keys: QueryKey[] = [organizationKeys.billing(referenceId), organizationKeys.lists()]
      await Promise.all(
        keys.map(async (queryKey) => {
          const filter = { queryKey, exact: true }
          try {
            await queryClient.cancelQueries(filter)
            await queryClient.invalidateQueries(filter, { throwOnError: true })
          } catch (error) {
            logger.warn('Failed to refresh organization data after upgrade', error)
          }
        })
      )
      if (!options?.signal?.aborted && data?.url && isSafeUrlScheme(data.url)) {
        window.location.href = data.url
      }
    },
    [session?.user?.id, queryClient, upgrade]
  )

  return { handleUpgrade }
}
