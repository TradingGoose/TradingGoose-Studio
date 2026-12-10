import { mutationOptions, type QueryClient, useQuery } from '@tanstack/react-query'
import { client } from '@/lib/auth-client'
import { createLogger } from '@/lib/logs/console/logger'
import { getOrganizationAccessState } from '@/lib/organization/access'
import { workspaceKeys } from '@/hooks/queries/workspace'
import type { LocaleCode } from '@/i18n/utils'

const logger = createLogger('OrganizationQueries')

export const organizationKeys = {
  all: ['organizations'] as const,
  lists: () => [...organizationKeys.all, 'list'] as const,
  details: () => [...organizationKeys.all, 'detail'] as const,
  detail: (id: string) => [...organizationKeys.details(), id] as const,
  billing: (id: string) => [...organizationKeys.detail(id), 'billing'] as const,
  members: (id: string) => [...organizationKeys.detail(id), 'members'] as const,
  memberUsage: (id: string) => [...organizationKeys.detail(id), 'member-usage'] as const,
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

async function fetchOrganizations() {
  const [billingResponse, orgsResponse, activeOrgResponse] = await Promise.all([
    fetch('/api/billing?context=user').then((r) => r.json()),
    client.organization.list(),
    client.organization.getFullOrganization(),
  ])

  return {
    organizations: orgsResponse.data || [],
    activeOrganization: activeOrgResponse.data,
    billingData: billingResponse,
  }
}

export function useOrganizations(options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: organizationKeys.lists(),
    queryFn: fetchOrganizations,
    enabled: options?.enabled ?? true,
    staleTime: 30 * 1000,
  })
}

async function fetchOrganization(orgId: string) {
  const response = await client.organization.getFullOrganization({
    query: { organizationId: orgId },
  })
  if (response.error) throw new Error(response.error.message)
  return response.data?.id === orgId ? response.data : null
}

export function useOrganization(orgId: string) {
  return useQuery({
    queryKey: organizationKeys.detail(orgId),
    queryFn: () => fetchOrganization(orgId),
    enabled: !!orgId,
    staleTime: 30 * 1000,
  })
}

async function fetchOrganizationBilling(orgId: string) {
  const response = await fetch(`/api/billing?context=organization&id=${orgId}`)

  if (!response.ok) {
    throw new Error('Failed to fetch organization billing data')
  }
  const payload = await response.json()
  const billingData = payload?.data ?? null
  return billingData?.organizationId === orgId
    ? {
        ...billingData,
        userRole: typeof payload?.userRole === 'string' ? payload.userRole : null,
      }
    : null
}

export function useOrganizationBilling(orgId: string) {
  return useQuery({
    queryKey: organizationKeys.billing(orgId),
    queryFn: () => fetchOrganizationBilling(orgId),
    enabled: !!orgId,
    retry: false,
    staleTime: 30 * 1000,
  })
}

export function useCurrentOrganizationAccessState(options?: { enabled?: boolean }) {
  const { data: organizationsData } = useOrganizations(options)
  const activeOrganizationId = organizationsData?.activeOrganization?.id ?? ''
  const { data: organizationBillingData } = useOrganizationBilling(activeOrganizationId)
  const activeOrganizationBilling =
    organizationBillingData?.organizationId === activeOrganizationId
      ? organizationBillingData
      : null
  const organizationRole = activeOrganizationBilling?.userRole
  const billingEnabled = organizationsData
    ? (organizationsData.billingData?.data?.billingEnabled ?? true)
    : false

  return {
    billingEnabled,
    canOpenSso: Boolean(organizationsData?.organizations.length),
    ...getOrganizationAccessState({
      billingEnabled,
      hasOrganization: Boolean(activeOrganizationId),
      isOrganizationAdmin: organizationRole === 'owner' || organizationRole === 'admin',
      organizationTier: activeOrganizationBilling?.subscriptionTier,
    }),
  }
}

async function fetchOrganizationWorkspaces(
  orgId: string,
  options?: { available?: boolean }
): Promise<OrganizationWorkspaceRecord[]> {
  const query = options?.available ? '?available=true' : ''
  const response = await fetch(`/api/organizations/${orgId}/workspaces${query}`)

  if (!response.ok) {
    const error = await response.json().catch(() => ({}))
    throw new Error(error.error || error.message || 'Failed to fetch organization workspaces')
  }

  const payload = await response.json()
  return payload?.data?.workspaces ?? []
}

export function useOrganizationBillingWorkspaces(orgId: string, enabled = true) {
  return useQuery({
    queryKey: organizationKeys.workspaces(orgId),
    queryFn: () => fetchOrganizationWorkspaces(orgId),
    enabled: Boolean(orgId) && enabled,
    staleTime: 30 * 1000,
  })
}

export function useAvailableOrganizationBillingWorkspaces(orgId: string, enabled = true) {
  return useQuery({
    queryKey: organizationKeys.availableWorkspaces(orgId),
    queryFn: () => fetchOrganizationWorkspaces(orgId, { available: true }),
    enabled: Boolean(orgId) && enabled,
    staleTime: 30 * 1000,
  })
}

async function fetchOrganizationMembers(orgId: string) {
  const response = await fetch(`/api/organizations/${orgId}/members?include=usage`)

  if (response.status === 404) {
    return { members: [] }
  }

  if (!response.ok) {
    throw new Error('Failed to fetch organization members')
  }
  return response.json()
}

export function useOrganizationMembers(orgId: string) {
  return useQuery({
    queryKey: organizationKeys.memberUsage(orgId),
    queryFn: () => fetchOrganizationMembers(orgId),
    enabled: !!orgId,
    staleTime: 30 * 1000,
  })
}

/**
 * Update organization usage limit mutation with optimistic updates
 */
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
  shouldReduceSeats?: boolean
}

interface CancelInvitationParams {
  invitationId: string
  orgId: string
}

interface UpdateSeatsParams {
  orgId: string
  seats: number
}

interface CreateOrganizationParams {
  name: string
  slug: string
  logo?: string
}

interface AssignWorkspaceToOrganizationParams {
  organizationId: string
  workspaceId: string
}

interface ReleaseWorkspaceFromOrganizationParams {
  organizationId: string
  workspaceId: string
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
      onMutate: async ({ organizationId, limit }) => {
        await queryClient.cancelQueries({ queryKey: organizationKeys.billing(organizationId) })

        const previousBillingData = queryClient.getQueryData(
          organizationKeys.billing(organizationId)
        )

        queryClient.setQueryData(organizationKeys.billing(organizationId), (old: any) => {
          if (!old) return old
          const currentUsage = old.totalCurrentUsage || 0
          const newPercentUsed = limit > 0 ? (currentUsage / limit) * 100 : 0

          return { ...old, totalUsageLimit: limit, percentUsed: newPercentUsed }
        })

        return { previousBillingData, organizationId }
      },
      onError: (_err, _variables, context) => {
        if (context?.previousBillingData && context?.organizationId) {
          queryClient.setQueryData(
            organizationKeys.billing(context.organizationId),
            context.previousBillingData
          )
        }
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
      onSuccess: (_data, variables) => {
        queryClient.invalidateQueries({ queryKey: organizationKeys.detail(variables.orgId) })
        queryClient.invalidateQueries({ queryKey: organizationKeys.billing(variables.orgId) })
        queryClient.invalidateQueries({ queryKey: organizationKeys.memberUsage(variables.orgId) })
        queryClient.invalidateQueries({ queryKey: organizationKeys.lists() })
      },
    })
  },

  removeMember(queryClient: QueryClient) {
    return mutationOptions({
      mutationFn: async ({ memberId, orgId, shouldReduceSeats }: RemoveMemberParams) => {
        const response = await fetch(
          `/api/organizations/${orgId}/members/${memberId}?shouldReduceSeats=${shouldReduceSeats}`,
          {
            method: 'DELETE',
          }
        )

        if (!response.ok) {
          const error = await response.json()
          throw new Error(error.message || 'Failed to remove member')
        }

        return response.json()
      },
      onSuccess: (_data, variables) => {
        queryClient.invalidateQueries({ queryKey: organizationKeys.detail(variables.orgId) })
        queryClient.invalidateQueries({ queryKey: organizationKeys.billing(variables.orgId) })
        queryClient.invalidateQueries({ queryKey: organizationKeys.memberUsage(variables.orgId) })
        queryClient.invalidateQueries({ queryKey: organizationKeys.lists() })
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
      onSuccess: (_data, variables) => {
        // Invalidate related queries
        queryClient.invalidateQueries({ queryKey: organizationKeys.detail(variables.orgId) })
        queryClient.invalidateQueries({ queryKey: organizationKeys.lists() })
      },
    })
  },

  updateSeats(queryClient: QueryClient) {
    return mutationOptions({
      mutationFn: async ({ seats, orgId }: UpdateSeatsParams) => {
        const response = await fetch(`/api/organizations/${orgId}/seats`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ seats }),
        })

        if (!response.ok) {
          const error = await response.json()
          throw new Error(error.error || 'Failed to update seats')
        }

        return response.json()
      },
      onSuccess: (_data, variables) => {
        queryClient.invalidateQueries({ queryKey: organizationKeys.detail(variables.orgId) })
        queryClient.invalidateQueries({ queryKey: organizationKeys.billing(variables.orgId) })
        queryClient.invalidateQueries({ queryKey: organizationKeys.lists() })
      },
    })
  },

  updateProfile(queryClient: QueryClient) {
    return mutationOptions({
      mutationFn: async ({
        organizationId,
        name,
        slug,
        logo,
      }: {
        organizationId: string
        name: string
        slug: string
        logo: string
      }) => {
        const response = await fetch(`/api/organizations/${organizationId}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, slug, logo }),
        })
        if (!response.ok) {
          const error = await response.json()
          throw Object.assign(new Error(error.error || 'Failed to update team'), {
            code: error.code,
          })
        }
        return response.json()
      },
      onSuccess: (_data, variables) =>
        Promise.all([
          queryClient.invalidateQueries({
            queryKey: organizationKeys.detail(variables.organizationId),
          }),
          queryClient.invalidateQueries({ queryKey: organizationKeys.lists() }),
        ]),
    })
  },

  updateRole(queryClient: QueryClient) {
    return mutationOptions({
      mutationFn: async ({
        orgId,
        userId,
        role,
      }: {
        orgId: string
        userId: string
        role: 'owner' | 'admin' | 'member'
      }) => {
        const response = await fetch(`/api/organizations/${orgId}/members/${userId}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ role }),
        })
        if (!response.ok)
          throw new Error((await response.json()).message || 'Failed to update role')
        return response.json()
      },
      onSuccess: (_data, variables) =>
        queryClient.invalidateQueries({ queryKey: organizationKeys.detail(variables.orgId) }),
    })
  },

  createOrganization(queryClient: QueryClient) {
    return mutationOptions({
      mutationFn: async ({ name, slug, logo }: CreateOrganizationParams) => {
        const result = await client.organization.create({
          name,
          slug,
          logo,
          keepCurrentActiveOrganization: true,
        })

        if (result.error) {
          throw Object.assign(new Error(result.error.message || 'Failed to create organization'), {
            code: result.error.code,
          })
        }

        if (!result.data?.id) {
          throw new Error('Failed to create organization')
        }

        return { success: true, organizationId: result.data.id }
      },
      onSuccess: () => {
        queryClient.invalidateQueries({ queryKey: organizationKeys.all })
      },
    })
  },

  assignWorkspace(queryClient: QueryClient) {
    return mutationOptions({
      mutationFn: async ({ organizationId, workspaceId }: AssignWorkspaceToOrganizationParams) => {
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
      onSuccess: (_data, variables) =>
        Promise.all([
          queryClient.invalidateQueries({
            queryKey: organizationKeys.workspaces(variables.organizationId),
          }),
          queryClient.invalidateQueries({
            queryKey: workspaceKeys.settings(variables.workspaceId),
          }),
          queryClient.invalidateQueries({ queryKey: workspaceKeys.adminLists() }),
          queryClient.invalidateQueries({
            queryKey: organizationKeys.billing(variables.organizationId),
          }),
        ]),
    })
  },

  releaseWorkspace(queryClient: QueryClient) {
    return mutationOptions({
      mutationFn: async ({
        organizationId,
        workspaceId,
      }: ReleaseWorkspaceFromOrganizationParams) => {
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
      onSuccess: (_data, variables) =>
        Promise.all([
          queryClient.invalidateQueries({
            queryKey: organizationKeys.workspaces(variables.organizationId),
          }),
          queryClient.invalidateQueries({
            queryKey: workspaceKeys.settings(variables.workspaceId),
          }),
          queryClient.invalidateQueries({ queryKey: workspaceKeys.adminLists() }),
          queryClient.invalidateQueries({
            queryKey: organizationKeys.billing(variables.organizationId),
          }),
        ]),
    })
  },
}
