import { getTableName, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as chatDetail from '@/app/api/chat/manage/[id]/route'
import * as chats from '@/app/api/chat/route'
import * as scheduleDetail from '@/app/api/schedules/[id]/route'
import * as scheduleStatus from '@/app/api/schedules/[id]/status/route'
import * as schedules from '@/app/api/schedules/route'
import * as hookDetail from '@/app/api/webhooks/[id]/route'
import * as testUrl from '@/app/api/webhooks/[id]/test-url/route'
import * as hooks from '@/app/api/webhooks/route'

const state = vi.hoisted(() => ({
  actor: 'A',
  role: null as string | null,
  grant: null as string | null,
  personal: false,
  writes: vi.fn(),
  sign: vi.fn(),
  queries: [] as string[],
}))
vi.mock('@/lib/auth', () => ({ getSession: async () => ({ user: { id: state.actor } }) }))
vi.mock('@/lib/credentials/oauth', () => ({
  resolveOAuthCredentialAccountForUser: vi.fn(),
  getOAuthAccessTokenForUserCredential: vi.fn(),
}))
vi.mock('@/lib/webhooks/test-tokens', () => ({ signTestWebhookToken: state.sign }))
vi.mock('@/lib/timezone/timezone-resolver', () => ({
  resolveTimezoneState: async () => ({ storageValue: 'UTC', utcOffsetMinutes: 0 }),
}))
vi.mock('@/lib/webhooks/webhook-helpers', () => ({
  getExternalSubscriptionCredentialIds: () => [],
  getWebhookSnapshotRevision: () => ({ updatedAt: new Date(), where: undefined }),
  toPublicAirtableWebhook: (value: unknown) => value,
  WebhookRevisionConflictError: class extends Error {},
}))
vi.mock('@tradinggoose/db', async () => {
  const schema = await import('@tradinggoose/db/schema')
  const hook = () => ({
    id: 'hook',
    workflowId: 'wf',
    blockId: 'trigger',
    path: 'test',
    provider: 'generic',
    isActive: true,
    updatedAt: new Date(),
  })
  const wf = () => ({ id: 'wf', userId: 'A', workspaceId: 'ws', name: 'Workflow' })
  const schedule = () => ({
    id: 'schedule',
    workflowId: 'wf',
    blockId: 'trigger',
    status: 'active',
    failedCount: 0,
    nextRunAt: new Date(),
    cronExpression: '*/15 * * * *',
    timezone: 'UTC',
  })
  const deployment = () => ({
    id: 'chat',
    userId: 'A',
    workflowId: 'wf',
    title: 'Chat',
    identifier: 'chat',
    authType: 'public',
  })
  const canRead = () =>
    state.personal || state.role === 'admin' || (state.role === 'member' && !!state.grant)
  const db = {
    select: (selection?: any) => {
      let table: unknown
      let condition: SQL
      const query: any = {
        from: (value: unknown) => {
          table = value
          return query
        },
        innerJoin: () => query,
        leftJoin: () => query,
        orderBy: () => query,
        limit: () => query,
        where: (value: SQL) => {
          condition = value
          return query
        },
        then: (resolve: any, reject: any) =>
          Promise.resolve()
            .then(() => {
              const compiled = condition ? new PgDialect().sqlToQuery(condition).sql : ''
              state.queries.push(compiled)
              if (table === schema.workspace)
                return [
                  {
                    id: 'ws',
                    ownerId: 'A',
                    billingOwnerType: state.personal ? 'user' : 'organization',
                    billingOwnerOrganizationId: state.personal ? null : 'team',
                  },
                ]
              if (table === schema.member) return state.role ? [{ role: state.role }] : []
              if (table === schema.permissions)
                return state.grant ? [{ permissionType: state.grant }] : []
              if (table === schema.workflow) return [wf()]
              if (table === schema.webhook) {
                if (!selection?.webhook) return [] // New generic webhook has no path collision.
                if (compiled.includes('billing_owner_type') && !canRead()) return []
                return [{ webhook: hook(), workflow: wf() }]
              }
              if (table === schema.workflowSchedule)
                return selection?.schedule
                  ? [{ schedule: schedule(), workflow: wf() }]
                  : [schedule()]
              if (table === schema.chat) {
                if (selection?.chat) return [{ chat: deployment(), workflowWorkspaceId: 'ws' }]
                expect(compiled).toContain('billing_owner_type')
                expect(new PgDialect().sqlToQuery(condition).params).toContain('admin')
                return state.personal || state.role === 'admin' ? [deployment()] : []
              }
              throw new Error(`Unexpected table ${getTableName(table as any)}`)
            })
            .then(resolve, reject),
      }
      return query
    },
    insert: (table: unknown) => ({
      values: (value: unknown) => {
        state.writes('insert', table, value)
        return { returning: async () => [hook()], onConflictDoUpdate: async () => [] }
      },
    }),
    update: (table: unknown) => ({
      set: (value: unknown) => ({
        where: () => {
          state.writes('update', table, value)
          return {
            then: (resolve: any) => Promise.resolve([]).then(resolve),
            returning: async () => [hook()],
          }
        },
      }),
    }),
    delete: (table: unknown) => ({
      where: () => {
        state.writes('delete', table)
        return {
          then: (resolve: any) => Promise.resolve([]).then(resolve),
          returning: async () => [hook()],
        }
      },
    }),
  }
  return { ...schema, db }
})
const cases = [
  { name: 'webhook GET', handler: hookDetail.GET, method: 'GET', access: 'read', status: 403 },
  {
    name: 'webhook PATCH',
    handler: hookDetail.PATCH,
    method: 'PATCH',
    access: 'write',
    status: 403,
    body: { isActive: false },
  },
  {
    name: 'webhook DELETE',
    handler: hookDetail.DELETE,
    method: 'DELETE',
    access: 'write',
    status: 403,
  },
  {
    name: 'webhook filtered GET',
    handler: hooks.GET,
    method: 'GET',
    access: 'read',
    list: 'webhooks',
    url: '?workflowId=wf&blockId=trigger',
  },
  {
    name: 'webhook discovery GET',
    handler: hooks.GET,
    method: 'GET',
    access: 'read',
    list: 'webhooks',
    discovery: true,
  },
  {
    name: 'webhook POST',
    handler: hooks.POST,
    method: 'POST',
    access: 'write',
    status: 403,
    success: 201,
    body: { workflowId: 'wf', blockId: 'trigger', path: 'new-hook', provider: 'generic' },
  },
  {
    name: 'webhook test-url POST',
    handler: testUrl.POST,
    method: 'POST',
    access: 'write',
    status: 403,
    body: {},
  },
  {
    name: 'schedule GET',
    handler: schedules.GET,
    method: 'GET',
    access: 'read',
    status: 403,
    url: '?workflowId=wf&blockId=trigger',
  },
  {
    name: 'schedule POST',
    handler: schedules.POST,
    method: 'POST',
    access: 'write',
    status: 403,
    body: {
      workflowId: 'wf',
      blockId: 'trigger',
      state: {
        blocks: {
          trigger: {
            id: 'trigger',
            type: 'schedule',
            subBlocks: {
              scheduleType: { value: 'minutes' },
              minutesInterval: { value: 15 },
              timezone: { value: 'UTC' },
            },
          },
        },
        edges: [],
        loops: {},
      },
    },
  },
  {
    name: 'schedule DELETE',
    handler: scheduleDetail.DELETE,
    method: 'DELETE',
    access: 'write',
    status: 403,
  },
  {
    name: 'schedule PUT',
    handler: scheduleDetail.PUT,
    method: 'PUT',
    access: 'write',
    status: 403,
    body: { action: 'disable' },
  },
  {
    name: 'schedule status GET',
    handler: scheduleStatus.GET,
    method: 'GET',
    access: 'read',
    status: 403,
  },
  {
    name: 'chat discovery GET',
    handler: chats.GET,
    method: 'GET',
    access: 'admin',
    list: 'deployments',
    discovery: true,
  },
  {
    name: 'chat management GET',
    handler: chatDetail.GET,
    method: 'GET',
    access: 'admin',
    status: 404,
  },
]
beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'http://localhost:3000')
  state.sign.mockResolvedValue('signed-token')
  state.actor = 'A'
  state.role = null
  state.grant = null
  state.personal = false
  state.queries = []
})
afterEach(() => vi.unstubAllEnvs())
describe.each([
  'departed creator',
  'team admin',
  'personal owner',
  'reader creator',
  'writer creator',
])('D1 %s current authority', (identity) => {
  it.each(cases)('$name', async (entry) => {
    state.actor = identity === 'team admin' ? 'B' : 'A'
    state.role =
      identity === 'team admin'
        ? 'admin'
        : identity.endsWith('creator') && identity !== 'departed creator'
          ? 'member'
          : null
    state.personal = identity === 'personal owner'
    state.grant =
      identity === 'reader creator' ? 'read' : identity === 'writer creator' ? 'write' : 'admin' // Departed creator retains a stale grant.
    const allowed =
      identity === 'team admin' ||
      state.personal ||
      (identity === 'writer creator' && entry.access !== 'admin') ||
      (identity === 'reader creator' && entry.access === 'read')
    const req = new NextRequest(`http://localhost:3000/api/test${entry.url ?? ''}`, {
      method: entry.method,
      ...(entry.body
        ? { body: JSON.stringify(entry.body), headers: { 'Content-Type': 'application/json' } }
        : {}),
    })
    const response = await (entry.handler as any)(req, { params: Promise.resolve({ id: 'id' }) })
    expect(response.status).toBe(allowed ? (entry.success ?? 200) : entry.list ? 200 : entry.status)
    const body = await response.json()
    if (entry.list) expect(body[entry.list]).toHaveLength(allowed ? 1 : 0)
    if (entry.discovery) {
      const query = state.queries.find((query) => query.includes('billing_owner_type'))!
      expect(query).toContain('select "member"."role"')
      expect(query).toContain('else null end')
      expect(query).not.toContain('"workflow"."user_id"')
      expect(query).not.toContain('"chat"."user_id"')
    }
    if (!allowed) {
      expect(state.writes).not.toHaveBeenCalled()
      expect(state.sign).not.toHaveBeenCalled()
    } else if (entry.access === 'write') {
      if (entry.name.includes('test-url')) expect(state.sign).toHaveBeenCalledOnce()
      else expect(state.writes).toHaveBeenCalledOnce()
    }
  })
})
