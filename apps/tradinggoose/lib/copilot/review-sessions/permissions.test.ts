import { db } from '@tradinggoose/db'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { buildDashboardWidgetDescriptor } from './identity'
import { verifyReviewTargetAccess, verifyWorkflowAccess } from './permissions'

const { select, resolveWorkspace, workflowAccess } = vi.hoisted(() => ({
  select: vi.fn(),
  resolveWorkspace: vi.fn(),
  workflowAccess: vi.fn(),
}))
vi.mock('@tradinggoose/db', () => ({ db: { select } }))
vi.mock('@/lib/workflows/utils', () => ({ readWorkflowAccessContext: workflowAccess }))
vi.mock('@/lib/yjs/server/entity-loaders', () => ({ resolveEntityWorkspaceId: resolveWorkspace }))

const skill = { entityKind: 'skill', entityId: 'skill-1', workspaceId: 'workspace-1' } as const
const layout = {
  entityKind: 'dashboard_layout',
  entityId: 'layout-1',
  workspaceId: 'workspace-1',
  ownerUserId: 'user-1',
} as const
const readable = {
  hasAccess: true,
  userPermission: 'read',
  workspaceId: 'workspace-1',
  isOwner: false,
}
const denied = { hasAccess: false, userPermission: null, workspaceId: null, isOwner: false }

function rows(...result: object[]) {
  const query = {
    from: () => query,
    where: () => Object.assign(Promise.resolve(result), { limit: () => result }),
  }
  select.mockReturnValueOnce(query)
}
function grant(...types: string[]) {
  rows({ ownerId: 'owner-1', billingOwnerType: 'user' })
  rows(...types.map((permissionType) => ({ permissionType })))
}

describe('review target permissions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resolveWorkspace.mockResolvedValue('workspace-1')
  })
  it('derives saved entity workspace from the canonical entity', async () => {
    select.mockImplementationOnce(() => {
      throw new Error('database unavailable')
    })
    await expect(verifyReviewTargetAccess('collaborator-1', skill, 'read')).rejects.toThrow(
      'database unavailable'
    )
    grant('read')
    expect(await verifyReviewTargetAccess('collaborator-1', skill, 'read')).toEqual(readable)
    expect(resolveWorkspace).toHaveBeenCalledWith('skill', 'skill-1', undefined, db)
  })
  it('uses the highest workspace permission when review access rows are duplicated', async () => {
    grant('read', 'write')
    expect(await verifyReviewTargetAccess('collaborator-1', skill, 'write')).toEqual({
      ...readable,
      userPermission: 'write',
    })
  })
  it.each([
    ['allows dashboard layout write-mode targets with workspace read access', layout],
    [
      'authorizes a widget child through only its owning layout scope',
      buildDashboardWidgetDescriptor({
        layoutId: 'layout-1',
        identityId: 'widget-1',
        workspaceId: 'workspace-1',
        ownerUserId: 'user-1',
      }),
    ],
  ] as const)('%s', async (_, target) => {
    rows({ workspaceId: 'workspace-1', userId: 'user-1' })
    grant('read')
    expect(await verifyReviewTargetAccess('user-1', target, 'write')).toEqual(readable)
  })
  it('rejects saved entity targets when the supplied workspace does not match the entity', async () => {
    resolveWorkspace.mockResolvedValueOnce('workspace-actual')
    expect(
      await verifyReviewTargetAccess(
        'collaborator-1',
        { ...skill, workspaceId: 'workspace-supplied' },
        'read'
      )
    ).toEqual(denied)
    expect(select).not.toHaveBeenCalled()
  })
  it('rejects workflow targets when the supplied workspace does not match the workflow', async () => {
    workflowAccess.mockResolvedValueOnce({
      workflow: {
        id: 'workflow-1',
        userId: 'member-1',
        workspaceId: 'workspace-actual',
      },
      workspaceOwnerId: 'owner-1',
      workspaceBillingOwnerType: 'user',
      workspacePermission: 'write',
      isOwner: false,
      isWorkspaceOwner: false,
    })

    const result = await verifyReviewTargetAccess(
      'collaborator-1',
      { entityKind: 'workflow', entityId: 'workflow-1', workspaceId: 'workspace-supplied' },
      'read'
    )

    expect(result).toEqual(denied)
  })

  it('refuses an entityless target without reading conversation or workspace rows', async () => {
    const result = await verifyReviewTargetAccess(
      'collaborator-1',
      { ...skill, entityId: null },
      'write'
    )
    expect(result.hasAccess).toBe(false)
    expect(select).not.toHaveBeenCalled()
    expect(resolveWorkspace).not.toHaveBeenCalled()
  })

  it('preserves read-only workspace permission for saved entity writes', async () => {
    grant('read')
    await expect(verifyReviewTargetAccess('collaborator-1', skill, 'write')).resolves.toMatchObject(
      { hasAccess: false, userPermission: 'read' }
    )
  })

  it('refuses another actor dashboard target before reading any entity or workspace', async () => {
    await expect(
      verifyReviewTargetAccess('collaborator-1', { ...layout, ownerUserId: 'owner-1' }, 'read')
    ).resolves.toMatchObject({ hasAccess: false })
    expect(select).not.toHaveBeenCalled()
  })

  it('treats canonical workspace owners as workflow admins without permission rows', async () => {
    workflowAccess.mockRejectedValueOnce(new Error('database unavailable'))
    await expect(verifyWorkflowAccess('owner-1', 'workflow-1', 'write')).rejects.toThrow(
      'database unavailable'
    )
    workflowAccess.mockResolvedValueOnce({
      workflow: {
        id: 'workflow-1',
        userId: 'member-1',
        workspaceId: 'workspace-1',
      },
      workspaceOwnerId: 'owner-1',
      workspaceBillingOwnerType: 'user',
      workspacePermission: null,
      isOwner: false,
      isWorkspaceOwner: true,
    })

    const result = await verifyWorkflowAccess('owner-1', 'workflow-1', 'write')

    expect(result).toEqual({
      hasAccess: true,
      userPermission: 'admin',
      workspaceId: 'workspace-1',
      isOwner: false,
    })
  })

  it('does not let workflow ownership bypass workspace read permission', async () => {
    workflowAccess.mockResolvedValueOnce({
      workflow: {
        id: 'workflow-1',
        userId: 'owner-1',
        workspaceId: 'workspace-1',
      },
      workspaceOwnerId: 'workspace-owner-1',
      workspaceBillingOwnerType: 'user',
      workspacePermission: 'read',
      isOwner: true,
      isWorkspaceOwner: false,
    })

    await expect(verifyWorkflowAccess('owner-1', 'workflow-1', 'write')).resolves.toMatchObject({
      hasAccess: false,
      userPermission: 'read',
      isOwner: true,
    })
  })
})
