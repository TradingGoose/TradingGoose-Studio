import { workflowSchedule } from '@tradinggoose/db/schema'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { jsonRoute } from '@/app/api/__test-utils__/utils'
import { GET } from './route'

const { session, permission, schedules, workflows } = vi.hoisted(() => ({
  session: vi.fn(),
  permission: vi.fn(),
  schedules: vi.fn(),
  workflows: vi.fn(),
}))
vi.mock('@/lib/auth', () => ({ getSession: session }))
vi.mock('@/lib/permissions/utils', () => ({ getUserEntityPermissions: permission }))
vi.mock('@tradinggoose/db', () => ({
  db: {
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({ limit: table === workflowSchedule ? schedules : workflows }),
      }),
    }),
  },
}))
const mockSchedule = {
  id: 'schedule-id',
  workflowId: 'workflow-id',
  status: 'active',
  failedCount: 0,
  lastRanAt: new Date('2024-01-01T00:00:00.000Z'),
  lastFailedAt: null,
  nextRunAt: new Date('2024-01-02T00:00:00.000Z'),
}

describe('Schedule Status API Route', () => {
  const request = jsonRoute({ GET }, { id: mockSchedule.id })
  beforeEach(() => {
    session.mockResolvedValue({ user: { id: 'user-id' } })
    permission.mockResolvedValue('admin')
    schedules.mockResolvedValue([mockSchedule])
    workflows.mockResolvedValue([{ userId: 'user-id', workspaceId: 'workspace-id' }])
  })
  it('returns schedule status successfully', async () => {
    expect(await request('GET', 200)).toMatchObject({
      status: 'active',
      failedCount: 0,
      nextRunAt: mockSchedule.nextRunAt.toISOString(),
      isDisabled: false,
    })
  })
  it('marks disabled schedules with isDisabled = true', async () => {
    schedules.mockResolvedValue([{ ...mockSchedule, status: 'disabled' }])
    expect(await request('GET', 200)).toMatchObject({
      status: 'disabled',
      isDisabled: true,
      lastFailedAt: null,
    })
  })
  it('returns 404 if schedule not found', async () => {
    schedules.mockResolvedValue([])
    expect((await request('GET', 404)).error).toBe('Schedule not found')
  })
  it('returns 404 if related workflow not found', async () => {
    workflows.mockResolvedValue([])
    expect((await request('GET', 404)).error).toBe('Workflow not found')
  })
  it('returns 403 without current workspace permission', async () => {
    permission.mockResolvedValue(null)
    expect((await request('GET', 403)).error).toBe('Not authorized to view this schedule')
  })
  it('returns 401 when user is not authenticated', async () => {
    session.mockResolvedValue(null)
    expect((await request('GET', 401)).error).toBe('Unauthorized')
  })
})
