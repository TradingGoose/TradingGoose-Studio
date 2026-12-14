/** @vitest-environment node */
import { workspace } from '@tradinggoose/db/schema'
import { NextRequest } from 'next/server'
import { beforeEach, expect, it, vi } from 'vitest'
import { readWorkflowAccessContext } from '@/lib/workflows/utils'
import { GET } from './route'

const state = vi.hoisted(() => ({ row: {} as any, list: vi.fn() }))
vi.mock('@tradinggoose/db', () => ({
  db: {
    select: (selection: Record<string, unknown>) => {
      expect(selection.workspaceBillingOwnerType).toBe(workspace.billingOwnerType)
      const query: any = {
        from: () => query,
        leftJoin: () => query,
        where: () => query,
        limit: async () => [state.row],
      }
      return query
    },
  },
}))
vi.mock('@/lib/auth/hybrid', () => ({
  checkHybridAuth: async () => ({ success: true, userId: 'A' }),
}))
vi.mock('@/lib/custom-tools/operations', () => ({
  listCustomTools: state.list,
  createCustomTools: vi.fn(),
}))
vi.mock('@/lib/yjs/server/entity-loaders', () => ({ deleteSavedEntity: vi.fn() }))
beforeEach(() => {
  vi.clearAllMocks()
  state.row = {
    id: 'workflow',
    userId: 'A',
    workspaceId: 'ws',
    workspaceOwnerId: 'A',
    workspaceBillingOwnerType: 'organization',
    workspacePermission: null,
  }
  state.list.mockResolvedValue([{ schema: 'private schema', code: 'private source' }])
})
it('L1 custom-tools GET denies a departed team creator through the real workflow access reader', async () => {
  const access = await readWorkflowAccessContext('workflow', 'A')
  expect(access).toMatchObject({
    isOwner: false,
    isWorkspaceOwner: false,
    workspacePermission: null,
  })
  const response = await GET(
    new NextRequest('http://localhost/api/tools/custom?workflowId=workflow')
  )
  expect(response.status).toBe(403)
  expect(await response.json()).toEqual({ error: 'Access denied' })
  expect(state.list).not.toHaveBeenCalled()
})
it.each([
  { permission: 'read', creator: 'A', owner: true, scope: 'current team creator' },
  { permission: 'read', creator: 'B', owner: false, scope: 'current team member' },
  { permission: 'admin', creator: 'A', owner: true, scope: 'personal owner' },
])('L1 preserves $scope custom-tool access', async ({ permission, creator, owner }) => {
  Object.assign(state.row, { workspacePermission: permission, userId: creator })
  expect(await readWorkflowAccessContext('workflow', 'A')).toMatchObject({
    isOwner: owner,
    workspaceBillingOwnerType: 'organization',
  })
  const response = await GET(
    new NextRequest('http://localhost/api/tools/custom?workflowId=workflow')
  )
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({
    data: [{ schema: 'private schema', code: 'private source' }],
  })
})
