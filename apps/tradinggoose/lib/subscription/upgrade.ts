import { useCallback } from 'react'
import { isSafeUrlScheme } from '@better-auth/core/utils/url'
import { type QueryKey, useQueryClient } from '@tanstack/react-query'
import { client, useSession } from '@/lib/auth-client'
import type { PublicBillingTierDisplay } from '@/lib/billing/public-catalog'
import { createLogger } from '@/lib/logs/console/logger'
import { organizationKeys } from '@/hooks/queries/organization'
import { resolveOrganizationUpgradeReference } from './upgrade-target'

const logger = createLogger('SubscriptionUpgrade')
export type BillingUpgradeTarget = Pick<
  PublicBillingTierDisplay,
  'id' | 'displayName' | 'ownerType'
>

export function useSubscriptionUpgrade() {
  const { data: session } = useSession()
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
      const userId = session?.user?.id
      if (!userId) {
        throw new Error('User not authenticated')
      }

      let referenceId = userId

      if (targetTier.ownerType === 'organization') {
        if (!options?.organizationId) {
          throw new Error('Select the organization whose subscription you want to change.')
        }

        const response = await fetch('/api/organizations', { signal: options.signal })
        if (!response.ok) throw new Error('Failed to check organization status')
        referenceId = resolveOrganizationUpgradeReference({
          organizationId: options.organizationId,
          organizationAccess: await response.json(),
        }).referenceId
      }

      if (options?.signal?.aborted) return
      const currentUrl = `${window.location.origin}${window.location.pathname}`
      const team = targetTier.ownerType === 'organization'
      const { data, error } = await client.subscription.upgrade({
        plan: targetTier.id,
        referenceId,
        customerType: targetTier.ownerType,
        successUrl: currentUrl,
        cancelUrl: currentUrl,
        returnUrl: currentUrl,
        ...(team && {
          annual: options?.annual,
          disableRedirect: true,
        }),
      })
      if (error) {
        if (options?.signal?.aborted) return
        throw new Error(`Failed to upgrade ${targetTier.displayName}: ${error.message}`)
      }
      if (!team) return

      const keys: QueryKey[] = [
        organizationKeys.billing(referenceId),
        organizationKeys.detail(referenceId),
        organizationKeys.lists(),
      ]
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
    [session?.user?.id, queryClient]
  )

  return { handleUpgrade }
}
