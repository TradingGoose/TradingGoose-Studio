import {
  keepPreviousData,
  mutationOptions,
  type QueryClient,
  useQuery,
} from '@tanstack/react-query'
import { refreshWorkspaceAccess } from '@/hooks/use-workspace-permissions'

/**
 * Query key factories for workspace-related queries
 */
export const workspaceKeys = {
  all: ['workspace'] as const,
  details: () => [...workspaceKeys.all, 'detail'] as const,
  detail: (id: string) => [...workspaceKeys.details(), id] as const,
  settings: (id: string) => [...workspaceKeys.detail(id), 'settings'] as const,
  permissions: (id: string) => [...workspaceKeys.detail(id), 'permissions'] as const,
  adminLists: () => [...workspaceKeys.all, 'adminList'] as const,
  adminList: (userId: string | undefined) => [...workspaceKeys.adminLists(), userId ?? ''] as const,
}

/**
 * Fetch workspace settings
 */
async function fetchWorkspaceSettings(workspaceId: string): Promise<WorkspaceSettingsResponse> {
  const [settingsResponse, permissionsResponse] = await Promise.all([
    fetch(`/api/workspaces/${workspaceId}`),
    fetch(`/api/workspaces/${workspaceId}/permissions`),
  ])

  if (!settingsResponse.ok || !permissionsResponse.ok) {
    throw new Error('Failed to fetch workspace settings')
  }

  const [settings, permissions] = await Promise.all([
    settingsResponse.json(),
    permissionsResponse.json(),
  ])

  return {
    settings,
    permissions,
  }
}

/**
 * Hook to fetch workspace settings
 */
export function useWorkspaceSettings(workspaceId: string) {
  return useQuery<WorkspaceSettingsResponse>({
    queryKey: workspaceKeys.settings(workspaceId),
    queryFn: () => fetchWorkspaceSettings(workspaceId),
    enabled: !!workspaceId,
    staleTime: 30 * 1000,
    placeholderData: keepPreviousData,
  })
}

/**
 * Update workspace settings mutation
 */
export type WorkspaceBillingOwner =
  | {
      type: 'user'
      userId: string
    }
  | {
      type: 'organization'
      organizationId: string
    }

export interface WorkspaceSettingsUser {
  userId: string
  name: string
  email: string
  permissionType: 'admin' | 'write' | 'read'
}

export interface WorkspaceSettingsResponse {
  settings: {
    workspace: {
      id: string
      ownerId: string
      billingOwner: WorkspaceBillingOwner
      permissions: 'admin' | 'write' | 'read' | null
    }
  } | null
  permissions: {
    users: WorkspaceSettingsUser[]
    currentUserPermission: 'admin' | 'write' | 'read'
  } | null
}

interface UpdateWorkspaceSettingsParams {
  workspaceId: string
  name?: string
  allowPersonalApiKeys?: boolean
  billingOwner?: WorkspaceBillingOwner
}

export const workspaceMutationOptions = {
  updateSettings(queryClient: QueryClient) {
    return mutationOptions({
      mutationFn: async ({ workspaceId, ...updates }: UpdateWorkspaceSettingsParams) => {
        const response = await fetch(`/api/workspaces/${workspaceId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(updates),
        })

        if (!response.ok) {
          const error = await response.json()
          throw new Error(error.error || error.message || 'Failed to update workspace settings')
        }

        return response.json()
      },
      onSuccess: (_data, { workspaceId, billingOwner }) => {
        if (billingOwner) refreshWorkspaceAccess([workspaceId])
        return Promise.all([
          queryClient.invalidateQueries({ queryKey: workspaceKeys.detail(workspaceId) }),
          queryClient.invalidateQueries({ queryKey: workspaceKeys.adminLists() }),
        ])
      },
    })
  },
}

/**
 * Workspace type returned by admin workspaces query
 */
export interface AdminWorkspace {
  id: string
  name: string
  isOwner: boolean
  ownerId?: string
  billingOwner?: WorkspaceBillingOwner
  canInvite: boolean
}

/**
 * Fetch workspaces where user has admin access
 */
async function fetchAdminWorkspaces(userId: string | undefined): Promise<AdminWorkspace[]> {
  if (!userId) {
    return []
  }

  const workspacesResponse = await fetch('/api/workspaces')
  if (!workspacesResponse.ok) {
    throw new Error('Failed to fetch workspaces')
  }

  const {
    workspaces,
  }: {
    workspaces: Array<{
      id: string
      name: string
      ownerId: string
      billingOwner: WorkspaceBillingOwner
      permissions: 'admin' | 'write' | 'read'
    }>
  } = await workspacesResponse.json()

  return workspaces
    .filter((ws) => ws.permissions === 'admin')
    .map(({ id, name, ownerId, billingOwner }) => ({
      id,
      name,
      ownerId,
      billingOwner,
      isOwner: billingOwner.type === 'user' && ownerId === userId,
      canInvite: true,
    }))
}

/**
 * Hook to fetch workspaces where user has admin access
 */
export function useAdminWorkspaces(userId: string | undefined) {
  return useQuery({
    queryKey: workspaceKeys.adminList(userId),
    queryFn: () => fetchAdminWorkspaces(userId),
    enabled: Boolean(userId),
    staleTime: 60 * 1000, // Cache for 60 seconds
    placeholderData: keepPreviousData,
  })
}
