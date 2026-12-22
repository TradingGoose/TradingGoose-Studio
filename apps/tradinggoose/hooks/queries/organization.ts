import { useEffect } from 'react'
import {
  keepPreviousData,
  mutationOptions,
  type QueryClient,
  type QueryFilters,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { client, useSession } from '@/lib/auth-client'
import { createLogger } from '@/lib/logs/console/logger'
import type { Organization } from '@/lib/organization'
import { getOrganizationAccessState, isOrganizationAdminRole } from '@/lib/organization/access'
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

type MembershipList = {
  billingEnabled: boolean
  organizations: { id: string; name: string; role: string | null; canConfigureSso: boolean }[]
}

async function fetchOrganizations({ signal }: { signal: AbortSignal }): Promise<MembershipList> {
  const response = await fetch('/api/billing?context=navigation', { signal })
  const data: MembershipList = response.ok && (await response.json())
  if (
    typeof data?.billingEnabled !== 'boolean' ||
    !Array.isArray(data.organizations) ||
    !data.organizations.every(
      (team) =>
        typeof team?.id === 'string' &&
        typeof team.name === 'string' &&
        typeof team.role === 'string' &&
        typeof team.canConfigureSso === 'boolean'
    )
  )
    throw new Error('Failed to fetch organizations')
  return data
}

export function useOrganizations(options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: organizationKeys.lists(),
    queryFn: fetchOrganizations,
    enabled: options?.enabled ?? true,
    staleTime: 30 * 1000,
  })
}

export function useOrganization(orgId: string) {
  const queryClient = useQueryClient()
  useEffect(
    () => () => {
      // Another view may still observe billing for the previous selection.
      const filter = { queryKey: organizationKeys.billing(orgId) }
      if (queryClient.isFetching(filter)) {
        void queryClient.cancelQueries(filter).then(() => queryClient.invalidateQueries(filter))
      }
    },
    [orgId, queryClient]
  )

  return useQuery({
    queryKey: organizationKeys.detail(orgId),
    queryFn: async ({ signal }) => {
      const { data, error } = await client.organization.getFullOrganization({
        query: { organizationId: orgId },
        fetchOptions: { signal },
      })
      if (error || data?.id !== orgId) throw new Error('Failed to fetch organization')
      return data
    },
    enabled: !!orgId,
    retry: false,
    staleTime: 30 * 1000,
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

export function useAdministeredOrganizations(options?: { enabled?: boolean }) {
  const { data, isSuccess, isLoading } = useOrganizations(options)
  const organizationsData = isSuccess && options?.enabled !== false ? data : undefined
  return {
    organizations:
      organizationsData?.organizations.filter(({ role }) => isOrganizationAdminRole(role)) ?? [],
    organizationsData,
    isLoading,
  }
}

export function useSsoOrganizations(options?: { enabled?: boolean }) {
  const { organizations, ...state } = useAdministeredOrganizations(options)
  return { ...state, organizations: organizations.filter((team) => team.canConfigureSso) }
}

export function useCurrentOrganizationAccessState(options?: { enabled?: boolean }) {
  const { organizations, organizationsData } = useAdministeredOrganizations(options)
  const { data: session } = useSession()
  const billingEnabled = organizationsData?.billingEnabled === true
  return {
    billingEnabled,
    ...getOrganizationAccessState({
      billingEnabled,
      hasOrganization: !!organizationsData?.organizations.length,
      isOrganizationAdmin: organizations.some(
        ({ id }) => id === session?.session?.activeOrganizationId
      ),
    }),
    canConfigureSso: organizations.some((team) => team.canConfigureSso),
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
    placeholderData: keepPreviousData,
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
}

interface CancelInvitationParams {
  invitationId: string
  orgId: string
}

export class ProfileSaveRejected extends Error {}

interface SaveProfileParams {
  organization?: Pick<Organization, 'id' | 'name' | 'slug'>
  name: string
  slug: string
  image?: { url: string; authorization: string }
}

interface OrganizationWorkspaceParams {
  organizationId: string
  workspaceId: string
}

function refreshBillingOwner(
  queryClient: QueryClient,
  { workspaceId, organizationId }: OrganizationWorkspaceParams
) {
  refreshWorkspaceAccess([workspaceId])
  return refreshQueries(queryClient, [
    { queryKey: organizationKeys.workspaces(organizationId), exact: true },
    {
      queryKey: organizationKeys.details(),
      predicate: ({ queryKey }) => queryKey.at(-1) === 'available',
    },
    { queryKey: workspaceKeys.detail(workspaceId) },
    { queryKey: workspaceKeys.adminLists() },
    { queryKey: organizationKeys.billing(organizationId) },
  ])
}

function refreshQueries(queryClient: QueryClient, affected: QueryFilters[]) {
  return Promise.all(
    affected.map(async (filter) => {
      // Invalidation alone can reuse a first fetch started before the write.
      await queryClient.cancelQueries(filter)
      return queryClient.invalidateQueries(filter)
    })
  )
}

export async function refreshMemberships(
  queryClient: QueryClient,
  update?: (teams: MembershipList['organizations']) => MembershipList['organizations']
) {
  const queryKey = organizationKeys.lists()
  await queryClient.cancelQueries({ queryKey })
  if (update) {
    queryClient.setQueryData<MembershipList>(
      queryKey,
      (list) => list && { ...list, organizations: update(list.organizations) }
    )
  }
  void queryClient.invalidateQueries({ queryKey })
}

function refreshTeam(queryClient: QueryClient, orgId: string) {
  return Promise.all([
    refreshMemberships(queryClient),
    queryClient.invalidateQueries({ queryKey: organizationKeys.detail(orgId) }),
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
      onMutate: async ({ organizationId, limit }) => {
        await queryClient.cancelQueries({ queryKey: organizationKeys.billing(organizationId) })

        const previousBillingData = queryClient.getQueryData(
          organizationKeys.billing(organizationId)
        )

        queryClient.setQueryData(organizationKeys.billing(organizationId), (old: any) => {
          if (!old) return old
          const currentUsage = old.data?.currentUsage || old.data?.usage?.current || 0
          const newPercentUsed = limit > 0 ? (currentUsage / limit) * 100 : 0

          return {
            ...old,
            data: {
              ...old.data,
              totalUsageLimit: limit,
              usage: {
                ...old.data?.usage,
                limit,
                percentUsed: newPercentUsed,
              },
              percentUsed: newPercentUsed,
            },
          }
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
      onSuccess: (_data, { orgId }) => refreshTeam(queryClient, orgId),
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
          removedBy === memberId
            ? refreshMemberships(queryClient, (teams) => teams.filter(({ id }) => id !== orgId))
            : refreshTeam(queryClient, orgId),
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
      onSuccess: (_data, { orgId }) => refreshTeam(queryClient, orgId),
    })
  },

  saveProfile(queryClient: QueryClient) {
    return mutationOptions({
      mutationFn: async ({ organization, name, slug, image }: SaveProfileParams) => {
        const headers = image && { 'x-profile-upload': image.authorization }
        if (organization) {
          const response = await fetch(`/api/organizations/${organization.id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', ...headers },
            body: JSON.stringify({
              name: name !== organization.name ? name : undefined,
              slug: slug !== organization.slug ? slug : undefined,
              logo: image?.url,
            }),
          })
          if (!response.ok) throw new ProfileSaveRejected((await response.json()).code)
          return { id: organization.id, name }
        }
        const { data, error } = await client.organization.create({
          name,
          slug,
          ...(image && { logo: image.url, fetchOptions: { headers } }),
          keepCurrentActiveOrganization: true,
        })
        if (error) throw new ProfileSaveRejected(error.code)
        if (!data?.id) throw new Error('Missing organization ID')
        return data
      },
      onSuccess: ({ id, name }, { organization }) => {
        if (organization)
          return refreshQueries(queryClient, [
            { queryKey: organizationKeys.lists(), exact: true },
            { queryKey: organizationKeys.detail(id), exact: true },
            { queryKey: organizationKeys.billing(id), exact: true },
          ])
        return refreshMemberships(queryClient, (teams) =>
          teams.some((team) => team.id === id)
            ? teams
            : [...teams, { id, name, role: null, canConfigureSso: false }]
        )
      },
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
