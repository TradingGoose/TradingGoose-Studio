import { workflow } from '@tradinggoose/db/schema'
import { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockRequest } from '@/app/api/__test-utils__/utils'
import { GET, POST } from './route'

const { session, upsert, remove, resolveTimezoneState } = vi.hoisted(() => ({
  session: vi.fn(),
  upsert: vi.fn(),
  remove: vi.fn(),
  resolveTimezoneState: vi.fn(),
}))
vi.mock('@/lib/auth', () => ({ getSession: session }))
vi.mock('@/lib/permissions/utils', () => ({ getUserEntityPermissions: async () => 'admin' }))
vi.mock('@/lib/timezone/timezone-resolver', () => ({ resolveTimezoneState }))
vi.mock('@/lib/telemetry/tracer', () => ({ trackPlatformEvent: vi.fn() }))
vi.mock('@tradinggoose/db', () => ({
  db: {
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({
          limit: () =>
            table === workflow
              ? [{ id: 'workflow-id', userId: 'user-id', workspaceId: 'workspace-id' }]
              : [
                  {
                    id: 'existing-schedule-id',
                    workflowId: 'workflow-id',
                    blockId: 'trigger-id',
                    cronExpression: '0 9 * * *',
                    timezone: 'America/New_York',
                    nextRunAt: new Date(),
                    status: 'active',
                  },
                ],
        }),
      }),
    }),
    insert: () => ({ values: () => ({ onConflictDoUpdate: upsert }) }),
    delete: () => ({ where: remove }),
  },
}))

describe('Schedule Configuration API Route', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    session.mockResolvedValue({ user: { id: 'user-id' } })
    resolveTimezoneState.mockResolvedValue({ storageValue: 'UTC', utcOffsetMinutes: 0 })
  })

  function schedule(scheduleType = 'daily') {
    const id = 'trigger-id'
    const subBlocks = {
      scheduleType: { value: scheduleType },
      dailyTime: { value: '09:00' },
      timezone: { value: 'UTC' },
    }
    return POST(
      createMockRequest('POST', {
        workflowId: 'workflow-id',
        blockId: id,
        state: { blocks: { [id]: { id, type: 'schedule', subBlocks } }, edges: [], loops: {} },
      })
    )
  }
  it.each([false, true])(
    'returns schedule status when timezone resolution fails: %s',
    async (fails) => {
      if (fails) {
        resolveTimezoneState.mockRejectedValueOnce(new Error('Market unavailable'))
      } else {
        resolveTimezoneState.mockResolvedValueOnce({
          name: 'America/New_York',
          utcOffset: '-04:00',
          utcOffsetMinutes: -240,
          dstOn: true,
          observesDst: true,
          storageValue: 'America/New_York',
        })
      }
      const response = await GET(
        new NextRequest('http://localhost/api/schedules?workflowId=workflow-id&blockId=trigger-id')
      )
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({
        schedule: {
          id: 'existing-schedule-id',
          timezone: 'America/New_York',
          utcOffset: fails ? null : '-04:00',
          status: 'active',
        },
        isDisabled: false,
        hasFailures: false,
        canBeReactivated: false,
      })
      expect(resolveTimezoneState).toHaveBeenCalledExactlyOnceWith('America/New_York')
    }
  )

  it('should create a new schedule successfully', async () => {
    const response = await schedule()
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      message: 'Schedule updated',
      cronExpression: '0 9 * * *',
      nextRunAt: expect.any(String),
    })
    expect(upsert).toHaveBeenCalledOnce()
  })
  it('removes a schedule when the schedule configuration is cleared', async () => {
    const response = await schedule('')
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ message: 'Schedule removed' })
    expect(remove).toHaveBeenCalledOnce()
    expect(upsert).not.toHaveBeenCalled()
  })
  it('should handle errors gracefully', async () => {
    upsert.mockRejectedValueOnce(new Error('Database error'))
    const response = await schedule()
    expect(response.status).toBe(500)
    expect(await response.json()).toMatchObject({ error: 'Failed to update workflow schedule' })
  })
  it('should require authentication', async () => {
    session.mockResolvedValueOnce(null)
    const response = await schedule()
    expect(response.status).toBe(401)
    expect(await response.json()).toMatchObject({ error: 'Unauthorized' })
  })
  it('should validate input data', async () => {
    const response = await POST(createMockRequest('POST', { workflowId: 'workflow-id' }))
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: 'Invalid request data' })
  })
})
