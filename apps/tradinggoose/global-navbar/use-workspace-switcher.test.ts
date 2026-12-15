/** @vitest-environment jsdom */

import React, { act } from 'react'
import { QueryClient } from '@tanstack/react-query'
import { createRoot, type Root } from 'react-dom/client'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { organizationMutationOptions } from '@/hooks/queries/organization'
import { type WorkspaceBillingOwner, workspaceMutationOptions } from '@/hooks/queries/workspace'
import {
  resetWorkspacePermissionsStore,
  useWorkspacePermissions,
} from '@/hooks/use-workspace-permissions'

const mockPush = vi.fn()
const mockReplace = vi.fn()
let mockSwitchToWorkspace = vi.fn()
let fetchMock: ReturnType<typeof vi.fn>
let originalFetch: typeof globalThis.fetch
let container: HTMLDivElement | null = null
let root: Root | null = null
let latestValue: any = null

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean
}
const previousActEnvironment = reactActEnvironment.IS_REACT_ACT_ENVIRONMENT

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true
})

afterAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
})

vi.mock('@/lib/auth-client', () => ({ client: {} }))
vi.mock('@/i18n/navigation', () => ({
  usePathname: () => '/workspace/ws-1/dashboard',
  useRouter: () => ({
    push: mockPush,
    replace: mockReplace,
  }),
}))

vi.mock('@/stores/workflows/registry/store', () => ({
  useWorkflowRegistry: (
    selector: (state: { switchToWorkspace: typeof mockSwitchToWorkspace }) => unknown
  ) =>
    selector({
      switchToWorkspace: mockSwitchToWorkspace,
    }),
}))

describe('useWorkspaceSwitcher', () => {
  beforeEach(() => {
    mockPush.mockReset()
    mockReplace.mockReset()
    mockSwitchToWorkspace = vi.fn()
    latestValue = null
    resetWorkspacePermissionsStore()

    fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        workspaces: [
          {
            id: 'ws-1',
            name: 'Workspace One',
            ownerId: 'user-1',
            permissions: 'admin',
            role: 'owner',
          },
        ],
      }),
    }))

    originalFetch = globalThis.fetch
    globalThis.fetch = fetchMock as typeof globalThis.fetch

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount()
      })
    }

    root = null
    container?.remove()
    container = null
    globalThis.fetch = originalFetch
  })

  it('keeps the standard workspace switcher behavior on admin routes', async () => {
    const { useWorkspaceSwitcher } = await import('@/global-navbar/use-workspace-switcher')

    function Harness() {
      latestValue = useWorkspaceSwitcher({ enabled: true })
      return null
    }

    await act(async () => {
      root?.render(React.createElement(Harness))
      await flush()
    })

    expect(latestValue).not.toBeNull()
    expect(latestValue.canManageWorkspaces).toBe(true)
    expect(latestValue.activeWorkspace?.id).toBe('ws-1')
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toContain('/api/workspaces')
    expect(mockReplace).not.toHaveBeenCalled()

    await act(async () => {
      latestValue.setWorkspaceMenuOpen(true)
      latestValue.handleStartEditing(latestValue.activeWorkspace)
      latestValue.setEditingWorkspaceName('Renamed workspace')
      latestValue.handleOpenInviteDialog(latestValue.activeWorkspace)
      latestValue.setWorkspaceToDelete(latestValue.activeWorkspace)
      latestValue.handleDeleteDialogChange(true)
    })

    expect(latestValue.workspaceMenuOpen).toBe(true)
    expect(latestValue.editingWorkspaceId).toBe('ws-1')
    expect(latestValue.inviteDialogOpen).toBe(true)
    expect(latestValue.deleteDialogOpen).toBe(true)
  })

  it('does not redirect during the workspace bootstrap fetch (server owns the root redirect)', async () => {
    const { useWorkspaceSwitcher } = await import('@/global-navbar/use-workspace-switcher')

    function Harness() {
      latestValue = useWorkspaceSwitcher({
        enabled: true,
        section: 'dashboard',
      })
      return null
    }

    await act(async () => {
      root?.render(React.createElement(Harness))
      await flush()
    })

    expect(fetchMock.mock.calls.map(([url]) => String(url))).toContain('/api/workspaces')
    expect(latestValue.activeWorkspace?.id).toBe('ws-1')
    expect(mockReplace).not.toHaveBeenCalled()
    expect(mockPush).not.toHaveBeenCalled()
  })

  it('refreshes both views from successful ownership and self-removal mutations only', async () => {
    const { useWorkspaceSwitcher } = await import('./use-workspace-switcher')
    const client = new QueryClient()
    const changes = client.getMutationCache()
    const workspaceId = 'ws-1'
    const userId = 'user-1'
    const team = { workspaceId, organizationId: 'team' }
    let role = 'admin'
    let billingOwner: WorkspaceBillingOwner = { type: 'user', userId }
    const reads = vi.fn()
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method) return Response.json({ data: { workspaceIds: [workspaceId] } })
      reads(url)
      return url === '/api/workspaces'
        ? Response.json({
            workspaces: [{ id: workspaceId, permissions: role, billingOwner }],
          })
        : Response.json({ currentUserPermission: role, users: [], total: 0 })
    })
    function Harness() {
      const navbar = useWorkspaceSwitcher({ enabled: true, userId })
      const permissions = useWorkspacePermissions(workspaceId, userId)
      latestValue = { ...navbar, permission: permissions.permissions?.currentUserPermission }
      return null
    }
    await act(async () => root!.render(React.createElement(Harness)))
    await act(async () => latestValue.handleOpenInviteDialog(latestValue.activeWorkspace))
    reads.mockClear()
    const remove = (memberId: string) =>
      changes
        .build(client, organizationMutationOptions.removeMember(client))
        .execute({ orgId: 'team', memberId })
    const patch = () => changes.build(client, workspaceMutationOptions.updateSettings(client))
    await act(async () => {
      await patch().execute({ workspaceId, name: 'Rename' })
      await remove('other')
      fetchMock.mockResolvedValueOnce(Response.json({ error: 'denied' }, { status: 403 }))
      await expect(
        changes.build(client, organizationMutationOptions.assignWorkspace(client)).execute(team)
      ).rejects.toThrow('denied')
    })
    expect(reads).not.toHaveBeenCalled()
    billingOwner = { type: 'organization', organizationId: team.organizationId }
    await act(async () => {
      await changes.build(client, organizationMutationOptions.assignWorkspace(client)).execute(team)
    })
    expect(latestValue.inviteWorkspace.billingOwner.type).toBe('organization')
    role = 'write'
    await act(async () => {
      await remove(userId)
    })
    expect(latestValue).toMatchObject({
      permission: 'write',
      activeWorkspace: { permissions: 'write' },
      inviteDialogOpen: false,
    })
    role = 'admin'
    await act(async () => {
      await patch().execute({
        workspaceId,
        billingOwner,
      })
    })
    expect(latestValue.permission).toBe('admin')
    expect(latestValue.inviteDialogOpen).toBe(false)
    billingOwner = { type: 'user', userId: 'original' }
    role = 'read'
    await act(async () => {
      await changes
        .build(client, organizationMutationOptions.releaseWorkspace(client))
        .execute(team)
    })
    expect(latestValue).toMatchObject({
      permission: 'read',
      activeWorkspace: { permissions: 'read', billingOwner: { type: 'user' } },
    })
    expect(reads).toHaveBeenCalledTimes(8)
    client.clear()
  })

  it('ignores an old navbar response after release removes the last grant', async () => {
    const { useWorkspaceSwitcher } = await import('./use-workspace-switcher')
    const client = new QueryClient()
    let finish!: (value: Response) => void
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve
        })
    )
    function Harness() {
      latestValue = useWorkspaceSwitcher({ enabled: true, userId: 'user-1', workspaceId: 'ws-1' })
      return null
    }
    await act(async () => root!.render(React.createElement(Harness)))
    fetchMock.mockImplementation(async () => Response.json({ workspaces: [] }))
    await act(async () => {
      await client
        .getMutationCache()
        .build(client, organizationMutationOptions.releaseWorkspace(client))
        .execute({ organizationId: 'team', workspaceId: 'ws-1' })
    })
    expect(fetchMock).toHaveBeenCalledTimes(3)
    await act(async () =>
      finish(Response.json({ workspaces: [{ id: 'ws-1', permissions: 'admin' }] }))
    )
    expect(latestValue).toMatchObject({
      workspaces: [],
      activeWorkspace: null,
      isWorkspacesLoading: false,
    })
    client.clear()
  })
})
