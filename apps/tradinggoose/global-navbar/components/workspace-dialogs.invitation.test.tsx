/** @vitest-environment jsdom */
import { act } from 'react'
import { QueryClient } from '@tanstack/react-query'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { organizationMutationOptions } from '@/hooks/queries/organization'
import { WorkspaceDialogs } from './workspace-dialogs'

const context = vi.hoisted(() => ({
  workspacePermissions: { users: [] as any[], total: 0, currentUserPermission: 'admin' },
  permissionsLoading: false,
  updatePermissions: vi.fn(),
  refetchPermissions: vi.fn(),
  userPermissions: { canAdmin: true },
}))
vi.mock('next/navigation', () => ({ useParams: () => ({}) }))
vi.mock('next-intl', () => ({ useLocale: () => 'en' }))
vi.mock('@/widgets/widgets/editor_workflow/context/workflow-route-context', () => ({
  useOptionalWorkflowRoute: () => null,
}))
vi.mock('@/app/workspace/[workspaceId]/providers/workspace-permissions-provider', () => ({
  useWorkspacePermissionsContext: () => context,
  useUserPermissionsContext: () => ({ canAdmin: true }),
  WorkspacePermissionsProvider: ({ children }: any) => children,
}))
afterEach(() => {
  vi.unstubAllGlobals()
  context.workspacePermissions.users = []
})
it.each([
  'personal',
  'team',
  'transfer',
  'release',
  'read failure',
  'existing teammate',
  'mixed recipients',
  'grant denied',
  'grant stale',
  'grant inactive',
  'external denied',
] as const)(
  'B4/R4/L5 workspace invitation routes current access for %s without reloading the navbar',
  async (scenario) => {
    const originalOwner = !['personal', 'transfer', 'read failure'].includes(scenario)
      ? { type: 'organization' as const, organizationId: 'team-B' }
      : { type: 'user' as const, userId: 'owner' }
    let currentOwner: typeof originalOwner = originalOwner
    const staleWorkspace = {
      id: 'ws',
      name: 'Workspace',
      ownerId: 'owner',
      role: 'owner' as const,
      permissions: 'admin' as const,
      billingOwner: originalOwner,
    }
    context.refetchPermissions.mockClear()
    const fetch = vi.fn(async (url: string, options?: RequestInit) => {
      if (url === '/api/workspaces/members') {
        const body = JSON.parse(options!.body as string)
        if (['grant denied', 'grant stale', 'grant inactive'].includes(scenario)) {
          return Response.json(
            { error: 'Current grant rejected' },
            { status: scenario === 'grant denied' ? 403 : scenario === 'grant stale' ? 409 : 400 }
          )
        }
        return ['existing teammate', 'mixed recipients'].includes(scenario) &&
          body.userEmail === 'guest@example.test'
          ? Response.json({ success: true })
          : Response.json({ code: 'TEAM_INVITATION_REQUIRED' }, { status: 409 })
      }
      if (
        url === '/api/organizations/team-B/invitations?batch=true' &&
        scenario === 'external denied'
      ) {
        return Response.json(
          { error: 'Organization owner or admin access required' },
          { status: 403 }
        )
      }
      if (url.startsWith('/api/organizations/team-B/workspaces')) {
        currentOwner =
          options?.method === 'DELETE'
            ? { type: 'user', userId: 'owner' }
            : { type: 'organization', organizationId: 'team-B' }
      }
      if (url === '/api/workspaces/ws') {
        return scenario === 'read failure'
          ? new Response(JSON.stringify({ error: 'Workspace not found or access denied' }), {
              status: 404,
            })
          : new Response(
              JSON.stringify({ workspace: { ...staleWorkspace, billingOwner: currentOwner } })
            )
      }
      return new Response(JSON.stringify({ success: true, invitations: [] }))
    })
    vi.stubGlobal('fetch', fetch)
    ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    try {
      await act(async () =>
        root.render(
          <WorkspaceDialogs
            workspaceUser={{ id: 'owner', email: 'owner@example.test' }}
            inviteDialogOpen
            onInviteDialogChange={vi.fn()}
            inviteWorkspace={staleWorkspace}
            deleteDialogOpen={false}
            onDeleteDialogChange={vi.fn()}
            workspaceToDelete={null}
            deleteError={null}
            isDeletingWorkspace={false}
            onConfirmDelete={vi.fn()}
          />
        )
      )
      if (scenario === 'transfer' || scenario === 'release') {
        const queryClient = new QueryClient()
        const options =
          scenario === 'transfer'
            ? organizationMutationOptions.assignWorkspace(queryClient)
            : organizationMutationOptions.releaseWorkspace(queryClient)
        const variables = { organizationId: 'team-B', workspaceId: 'ws' }
        await act(async () => {
          const result = await options.mutationFn!(variables, {} as never)
          await options.onSuccess!(result, variables, undefined, {} as never)
        })
        expect(staleWorkspace.billingOwner).toBe(originalOwner)
        expect(currentOwner).not.toEqual(originalOwner)
      }
      const input = document.querySelector<HTMLInputElement>('#emails')!
      context.refetchPermissions.mockClear()
      for (const email of scenario === 'mixed recipients'
        ? ['guest@example.test', 'external@example.test']
        : ['guest@example.test']) {
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
            input,
            email
          )
          input.dispatchEvent(new Event('input', { bubbles: true }))
        })
        await act(async () =>
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
        )
      }
      await act(async () =>
        document
          .querySelector('form')!
          .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      )
      const sent = fetch.mock.calls.find(
        ([url, options]) => options?.method === 'POST' && url.includes('invitations')
      )!
      expect(fetch.mock.calls.map(([url]) => url)).toContain('/api/workspaces/ws')
      if (scenario === 'read failure') {
        expect(sent).toBeUndefined()
        expect(document.body.textContent).toContain('Workspace not found or access denied')
        return
      }
      const organizationId =
        currentOwner.type === 'organization' ? currentOwner.organizationId : undefined
      const grants = fetch.mock.calls.filter(
        ([url, options]) => url === '/api/workspaces/members' && options?.method === 'POST'
      )
      expect(grants).toHaveLength(organizationId ? (scenario === 'mixed recipients' ? 2 : 1) : 0)
      if (organizationId) {
        expect(JSON.parse(grants[0][1]!.body as string)).toEqual({
          workspaceId: 'ws',
          organizationId: 'team-B',
          userEmail: 'guest@example.test',
          permission: 'read',
        })
      }
      if (scenario === 'existing teammate' || scenario.startsWith('grant ')) {
        expect(sent).toBeUndefined()
        if (scenario === 'existing teammate') expect(context.refetchPermissions).toHaveBeenCalled()
        else {
          expect(document.body.textContent).toContain('Current grant rejected')
          expect(context.refetchPermissions).not.toHaveBeenCalled()
        }
        return
      }
      if (scenario === 'external denied') {
        expect(document.body.textContent).toContain('Organization owner or admin access required')
        expect(context.refetchPermissions).not.toHaveBeenCalled()
      }
      expect(sent).toBeTruthy()
      expect(sent[0]).toBe(
        organizationId
          ? '/api/organizations/team-B/invitations?batch=true'
          : '/api/workspaces/invitations'
      )
      expect(JSON.parse(sent[1]!.body as string)).toEqual(
        organizationId
          ? {
              email:
                scenario === 'mixed recipients' ? 'external@example.test' : 'guest@example.test',
              role: 'member',
              workspaceInvitations: [{ workspaceId: 'ws', permission: 'read' }],
              locale: 'en',
            }
          : {
              email: 'guest@example.test',
              role: 'member',
              workspaceId: 'ws',
              permission: 'read',
              locale: 'en',
            }
      )
    } finally {
      await act(async () => root.unmount())
      container.remove()
    }
  }
)

it.each(['organization', 'user'] as const)(
  'C5 sharing distinguishes derived team authority from direct grants in a %s workspace',
  async (ownerType) => {
    context.workspacePermissions.users = [
      {
        userId: 'derived-owner',
        email: 'owner@example.test',
        permissionType: 'admin',
        permissionSource: ownerType === 'organization' ? 'organization' : 'workspace',
      },
      {
        userId: 'derived-admin',
        email: 'admin@example.test',
        permissionType: 'admin',
        permissionSource: ownerType === 'organization' ? 'organization' : 'workspace',
      },
      {
        userId: 'direct-reader',
        email: 'reader@example.test',
        permissionType: 'read',
        permissionSource: 'workspace',
      },
      {
        userId: 'direct-admin',
        email: 'direct@example.test',
        permissionType: 'admin',
        permissionSource: 'workspace',
      },
    ]
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ invitations: [] }))
    )
    ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    try {
      await act(async () =>
        root.render(
          <WorkspaceDialogs
            workspaceUser={{ id: 'actor', email: 'actor@example.test' }}
            inviteDialogOpen
            onInviteDialogChange={vi.fn()}
            inviteWorkspace={{
              id: 'ws',
              name: 'Workspace',
              ownerId: 'derived-owner',
              role: 'member',
              permissions: 'admin',
              billingOwner:
                ownerType === 'organization'
                  ? { type: 'organization', organizationId: 'team' }
                  : { type: 'user', userId: 'derived-owner' },
            }}
            deleteDialogOpen={false}
            onDeleteDialogChange={vi.fn()}
            workspaceToDelete={null}
            deleteError={null}
            isDeletingWorkspace={false}
            onConfirmDelete={vi.fn()}
          />
        )
      )
      const row = (email: string) =>
        [...document.querySelectorAll('span')]
          .find((element) => element.textContent === email)!
          .closest('div.py-2')!
      if (ownerType === 'organization') {
        for (const email of ['owner@example.test', 'admin@example.test']) {
          expect(row(email).textContent).toContain('Admin · Team role')
          expect(row(email).querySelectorAll('button')).toHaveLength(0)
          expect(row(email).querySelector('[title="Managed in Team Management"]')).toBeTruthy()
        }
      } else {
        expect(row('owner@example.test').querySelector<HTMLButtonElement>('button')!.disabled).toBe(
          true
        )
        expect(row('admin@example.test').querySelector<HTMLButtonElement>('button')!.disabled).toBe(
          false
        )
      }
      for (const email of ['reader@example.test', 'direct@example.test']) {
        expect(row(email).querySelectorAll('button')).toHaveLength(4)
        expect(row(email).querySelector<HTMLButtonElement>('button')!.disabled).toBe(false)
      }
    } finally {
      await act(async () => root.unmount())
      container.remove()
    }
  }
)
