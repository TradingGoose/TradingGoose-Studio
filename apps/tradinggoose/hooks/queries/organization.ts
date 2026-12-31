import { mutationOptions, type QueryClient, useQuery } from '@tanstack/react-query'
import { client } from '@/lib/auth-client'
import { createLogger } from '@/lib/logs/console/logger'
import { getOrganizationAccessState } from '@/lib/organization/access'
import { usePublicBillingCatalog } from '@/hooks/queries/public-billing-catalog'
import { workspaceKeys } from '@/hooks/queries/workspace'
import { refreshWorkspaceAccess } from '@/hooks/use-workspace-permissions'
import type { LocaleCode } from '@/i18n/utils'

const logger = createLogger('OrganizationQueries')

export const organizationKeys = {
  all: ['organizations'] as const,
  lists: () => [...organizationKeys.all, 'list'] as const,
  details: () => [...organizationKeys.all, 'detail'] as const,
  detail: (id: string) => [...organizationKeys.details(), id] as const,
  billing: (id: string) => [...organizationKeys.detail(id), 'billing'] as const,
  workspaces: (id: string) => [...organizationKeys.detail(id), 'workspaces'] as const,
  availableWorkspaces: (id: string) => [...organizationKeys.workspaces(id), 'available'] as const,
}

export type OrganizationWorkspaceBillingOwner =
  | { type: 'user'; userId: string }
  | { type: 'organization'; organizationId: string }

export interface OrganizationWorkspaceRecord {
  id: string
  name: string
  ownerId: string
  ownerName?: string | null
  billingOwner: OrganizationWorkspaceBillingOwner
}

export function useOrganizations(options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: organizationKeys.lists(),
    queryFn: async ({ signal }) => {
      const fetchOptions = { signal }
      const readActive = () => client.organization.getFullOrganization({ fetchOptions })
      const team = await readActive()
      if (team.error) throw new Error('Failed to fetch organization')
      let activeOrganization = team.data
      // Membership is account-wide, but creation activates only the creating session.
      if (!activeOrganization) {
        const memberships = await client.organization.list({ fetchOptions })
        if (memberships.error) throw new Error('Failed to fetch memberships')
        const organizationId = memberships.data[0]?.id
        if (organizationId) {
          const active = await client.organization.setActive({ organizationId, fetchOptions })
          if (active.error) throw new Error('Failed to activate organization')
          const details = await readActive()
          if (details.error || details.data?.id !== organizationId)
            throw new Error('Failed to fetch organization')
          activeOrganization = details.data
        }
      }
      return { activeOrganization }
    },
    enabled: options?.enabled ?? true,
    staleTime: (query) => (query.state.data?.activeOrganization ? 30 * 1000 : 0),
    refetchOnWindowFocus: (query) => !query.state.data?.activeOrganization,
  })
}

async function fetchOrganizationBilling(orgId: string, signal: AbortSignal) {
  const response = await fetch(`/api/billing?context=organization&id=${orgId}`, { signal })

  if (!response.ok) {
    throw new Error('Failed to fetch organization billing data')
  }
  const payload = await response.json()
  const billingData = payload?.data ?? null
  return billingData
    ? {
        ...billingData,
        userRole: typeof payload?.userRole === 'string' ? payload.userRole : null,
      }
    : null
}

export function useOrganizationBilling(orgId: string) {
  return useQuery({
    enabled: !!orgId,
    queryKey: organizationKeys.billing(orgId),
    queryFn: ({ signal }) => fetchOrganizationBilling(orgId, signal),
    retry: false,
    staleTime: 30 * 1000,
  })
}

export function useCurrentOrganizationAccessState(options?: { enabled?: boolean }) {
  const { data: organizationsData } = useOrganizations(options)
  const { data: catalog } = usePublicBillingCatalog()
  const activeOrganizationId = organizationsData?.activeOrganization?.id ?? ''
  const { data: organizationBillingData } = useOrganizationBilling(activeOrganizationId)
  const activeOrganizationBilling =
    organizationBillingData?.organizationId === activeOrganizationId
      ? organizationBillingData
      : null
  const organizationRole = activeOrganizationBilling?.userRole
  const billingEnabled = catalog?.billingEnabled === true

  return {
    billingEnabled,
    ...getOrganizationAccessState({
      billingEnabled: activeOrganizationId
        ? activeOrganizationBilling?.billingEnabled !== false
        : Boolean(organizationsData) && billingEnabled,
      hasOrganization: Boolean(activeOrganizationId),
      isOrganizationAdmin: organizationRole === 'owner' || organizationRole === 'admin',
      organizationTier: activeOrganizationBilling?.subscriptionTier,
    }),
  }
}

async function fetchOrganizationWorkspaces(
  orgId: string,
  signal: AbortSignal,
  available = false
): Promise<{ organizationId: string; workspaces: OrganizationWorkspaceRecord[] }> {
  const query = available ? '?available=true' : ''
  const response = await fetch(`/api/organizations/${orgId}/workspaces${query}`, { signal })

  if (!response.ok) {
    const error = await response.json().catch(() => ({}))
    throw new Error(error.error || error.message || 'Failed to fetch organization workspaces')
  }

  const payload = await response.json()
  return { organizationId: orgId, workspaces: payload?.data?.workspaces ?? [] }
}

export function useOrganizationBillingWorkspaces(orgId: string, enabled = true) {
  return useQuery({
    queryKey: organizationKeys.workspaces(orgId),
    queryFn: ({ signal }) => fetchOrganizationWorkspaces(orgId, signal),
    enabled: Boolean(orgId) && enabled,
    staleTime: 30 * 1000,
  })
}

export function useAvailableOrganizationBillingWorkspaces(orgId: string, enabled = true) {
  return useQuery({
    queryKey: organizationKeys.availableWorkspaces(orgId),
    queryFn: ({ signal }) => fetchOrganizationWorkspaces(orgId, signal, true),
    enabled: Boolean(orgId) && enabled,
    staleTime: 30 * 1000,
  })
}

interface UpdateOrganizationUsageLimitParams {
  organizationId: string
  limit: number
}

interface InviteMemberParams {
  email: string
  workspaceInvitations?: Array<{ workspaceId: string; permission: 'admin' | 'write' | 'read' }>
  orgId: string
}

interface RemoveMemberParams {
  memberId: string
  orgId: string
}

interface CancelInvitationParams {
  invitationId: string
  orgId: string
}

interface OrganizationWorkspaceParams {
  organizationId: string
  workspaceId: string
}

async function refreshTeam(queryClient: QueryClient) {
  await queryClient.cancelQueries({ queryKey: organizationKeys.all })
  return queryClient.invalidateQueries({ queryKey: organizationKeys.all })
}

function refreshBillingOwner(
  queryClient: QueryClient,
  { workspaceId, organizationId }: OrganizationWorkspaceParams
) {
  refreshWorkspaceAccess([workspaceId])
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: organizationKeys.workspaces(organizationId) }),
    queryClient.invalidateQueries({ queryKey: workspaceKeys.detail(workspaceId) }),
    queryClient.invalidateQueries({ queryKey: workspaceKeys.adminLists() }),
    queryClient.invalidateQueries({ queryKey: organizationKeys.billing(organizationId) }),
  ])
}

export const organizationMutationOptions = {
  updateUsageLimit(queryClient: QueryClient) {
    return mutationOptions({
      mutationFn: async ({ organizationId, limit }: UpdateOrganizationUsageLimitParams) => {
        const response = await fetch('/api/usage', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ context: 'organization', organizationId, limit }),
        })

        if (!response.ok) {
          const error = await response.json()
          throw new Error(error.error || error.message || 'Failed to update usage limit')
        }

        return response.json()
      },
      onSettled: (_data, _error, variables) =>
        queryClient.invalidateQueries({
          queryKey: organizationKeys.billing(variables.organizationId),
        }),
    })
  },

  inviteMember(queryClient: QueryClient, locale: LocaleCode) {
    return mutationOptions({
      mutationFn: async ({ email, workspaceInvitations, orgId }: InviteMemberParams) => {
        const response = await fetch(`/api/organizations/${orgId}/invitations?batch=true`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            emails: [email],
            workspaceInvitations,
            locale,
          }),
        })

        if (!response.ok) {
          const error = await response.json()
          throw new Error(error.error || error.message || 'Failed to invite member')
        }

        return response.json()
      },
      onSuccess: () => refreshTeam(queryClient),
    })
  },

  removeMember(queryClient: QueryClient) {
    return mutationOptions({
      mutationFn: async ({ memberId, orgId }: RemoveMemberParams) => {
        const response = await fetch(`/api/organizations/${orgId}/members/${memberId}`, {
          method: 'DELETE',
        })

        if (!response.ok) {
          const error = await response.json()
          throw new Error(error.message || 'Failed to remove member')
        }

        return response.json()
      },
      onSuccess: (data, { orgId, memberId }) => {
        const { workspaceIds, removedBy } = data.data
        refreshWorkspaceAccess(workspaceIds, memberId)
        const detail = { queryKey: organizationKeys.detail(orgId) }
        if (removedBy === memberId) queryClient.removeQueries(detail)
        return Promise.all([
          refreshTeam(queryClient),
          ...workspaceIds.map((id: string) =>
            queryClient.invalidateQueries({ queryKey: workspaceKeys.detail(id) })
          ),
          queryClient.invalidateQueries({ queryKey: workspaceKeys.adminList(memberId) }),
        ])
      },
    })
  },

  cancelInvitation(queryClient: QueryClient) {
    return mutationOptions({
      mutationFn: async ({ invitationId, orgId }: CancelInvitationParams) => {
        const response = await fetch(
          `/api/organizations/${orgId}/invitations?invitationId=${invitationId}`,
          {
            method: 'DELETE',
          }
        )

        if (!response.ok) {
          const error = await response.json()
          throw new Error(error.message || 'Failed to cancel invitation')
        }

        return response.json()
      },
      onSuccess: () => refreshTeam(queryClient),
    })
  },

  createOrganization(queryClient: QueryClient) {
    return mutationOptions({
      mutationFn: async (team: { name: string; slug: string }) => {
        const { data, error } = await client.organization.create(team)
        if (!data || error) throw new Error(error?.message || 'Failed to create organization')
        return data
      },
      onSuccess: () => refreshTeam(queryClient),
    })
  },

  assignWorkspace(queryClient: QueryClient) {
    return mutationOptions({
      mutationFn: async ({ organizationId, workspaceId }: OrganizationWorkspaceParams) => {
        const response = await fetch(`/api/organizations/${organizationId}/workspaces`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ workspaceId }),
        })

        if (!response.ok) {
          const error = await response.json().catch(() => ({}))
          logger.error('Failed to assign workspace billing owner to organization', {
            organizationId,
            workspaceId,
            status: response.status,
            error,
          })
          throw new Error(
            error.error || error.message || 'Failed to assign workspace billing owner'
          )
        }

        return response.json()
      },
      onSuccess: (_data, variables) => refreshBillingOwner(queryClient, variables),
    })
  },

  releaseWorkspace(queryClient: QueryClient) {
    return mutationOptions({
      mutationFn: async ({ organizationId, workspaceId }: OrganizationWorkspaceParams) => {
        const response = await fetch(
          `/api/organizations/${organizationId}/workspaces?workspaceId=${encodeURIComponent(workspaceId)}`,
          {
            method: 'DELETE',
          }
        )

        if (!response.ok) {
          const error = await response.json().catch(() => ({}))
          logger.error('Failed to release workspace billing owner from organization', {
            organizationId,
            workspaceId,
            status: response.status,
            error,
          })
          throw new Error(
            error.error || error.message || 'Failed to release workspace billing ownership'
          )
        }

        return response.json()
      },
      onSuccess: (_data, variables) => refreshBillingOwner(queryClient, variables),
    })
  },
}
