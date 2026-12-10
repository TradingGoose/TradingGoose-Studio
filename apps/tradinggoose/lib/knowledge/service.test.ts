/** @vitest-environment node */
import { db } from '@tradinggoose/db'
import { knowledgeBase, workspace } from '@tradinggoose/db/schema'
import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { beforeEach, expect, it, vi } from 'vitest'
import { deleteSavedEntity } from '@/lib/yjs/server/entity-loaders'
import { copyKnowledgeBaseToWorkspace, createKnowledgeBase } from './service'
import type { CreateKnowledgeBaseData } from './types'

const state = vi.hoisted(() => ({
  events: [] as string[],
  tails: new Map<string, Promise<void>>(),
  transactionId: 0,
  firstWorkspace: Promise.resolve(),
  inserted: [] as any[],
}))
vi.mock('@/lib/billing/settings', () => ({
  getBillingGateState: async () => ({ billingEnabled: false }),
}))
vi.mock('@/lib/billing/storage', async () => ({
  withWorkspaceStorage: (await import('@/lib/billing/storage/tracking')).withWorkspaceStorage,
}))
vi.mock('@/lib/permissions/utils', () => ({
  getUserEntityPermissions: async () => 'write',
  checkWorkspaceAccess: async () => ({ canWrite: true }),
}))
vi.mock('@/lib/knowledge/documents/service', () => ({
  enqueueDocumentProcessingJobs: vi.fn(),
  deleteDocumentRecordsInTransaction: async () => ({ result: [], fileUrls: [] }),
}))
vi.mock('@/lib/knowledge/documents/storage', () => ({
  copyKnowledgeDocumentFile: vi.fn(),
  deleteKnowledgeDocumentFiles: vi.fn(),
}))
vi.mock('@/lib/yjs/server/snapshot-bridge', () => ({
  refreshEntityListSession: async () => {
    state.events.push('refresh')
  },
  runYjsDrainFencedTransaction: async (_target: unknown, write: any) => {
    state.events.push('fence-drain')
    return db.transaction(write)
  },
}))
vi.mock('@tradinggoose/db', () => {
  const store = (id: number, held: Set<string>, releases: Array<() => void>) => {
    const acquire = async (key: string) => {
      if (held.has(key)) return
      state.events.push(`${id}:wait:${key}`)
      const previous = state.tails.get(key)
      let release!: () => void
      state.tails.set(
        key,
        new Promise<void>((resolve) => {
          release = resolve
        })
      )
      await previous
      held.add(key)
      releases.push(release)
      state.events.push(`${id}:lock:${key}`)
      if (id === 1 && key === 'workspace') await state.firstWorkspace
    }
    return {
      id,
      select: () => {
        let table: unknown
        let locked = false
        const read = async () => {
          if (locked) {
            expect(table).toBe(workspace)
            await acquire('workspace')
          }
          if (table === workspace) return [{ id: 'ws' }]
          if (table === knowledgeBase) return [{ id: 'kb', workspaceId: 'ws', name: 'Source' }]
          return []
        }
        const q: any = {
          from: (t: unknown) => {
            table = t
            return q
          },
          where: () => q,
          orderBy: () => q,
          limit: () => q,
          for: (mode: string) => {
            expect(mode).toBe('update')
            locked = true
            return q
          },
          then: (resolve: any, reject: any) => read().then(resolve, reject),
        }
        return q
      },
      execute: async (statement: SQL) => {
        const { params } = new PgDialect().sqlToQuery(statement)
        expect(params[1]).toBe('knowledge_base:ws')
        await acquire('list')
      },
      insert: (table: unknown) => ({
        values: async (row: unknown) => {
          expect(table).toBe(knowledgeBase)
          await acquire('workspace') // Model the immediate workspace FK check.
          expect(held.has('list')).toBe(true)
          state.events.push(`${id}:insert`)
          state.inserted.push(row)
        },
      }),
      update: () => ({
        set: () => ({
          where: () => ({
            returning: async () => {
              expect([...held]).toEqual(['workspace', 'list'])
              state.events.push(`${id}:delete`)
              return [{ id: 'kb' }]
            },
          }),
        }),
      }),
    }
  }
  return {
    db: {
      ...store(0, new Set(), []),
      transaction: async (write: any) => {
        const id = ++state.transactionId
        const releases: Array<() => void> = []
        try {
          const result = await write(store(id, new Set(), releases))
          state.events.push(`${id}:commit`)
          return result
        } finally {
          releases.reverse().forEach((release) => release())
        }
      },
    },
  }
})
beforeEach(() => {
  state.events = []
  state.tails.clear()
  state.transactionId = 0
  state.firstWorkspace = Promise.resolve()
  state.inserted = []
})
const input: CreateKnowledgeBaseData = {
  name: 'New',
  workspaceId: 'ws',
  userId: 'actor',
  embeddingModel: 'openai/text-embedding-3-small',
  embeddingDimension: 1536,
  chunkingConfig: { maxSize: 1000, minSize: 100, overlap: 100 },
}
const operations = {
  create: () =>
    createKnowledgeBase(input, 'request', {
      beforeInsert: async (tx) => {
        const id = (tx as unknown as { id: number }).id
        expect(state.events).toContain(`${id}:lock:list`)
        await tx.select().from(knowledgeBase)
        state.events.push(`${id}:before-insert`)
      },
    }),
  copy: () => copyKnowledgeBaseToWorkspace('kb', 'ws', 'actor', 'request'),
  delete: () => deleteSavedEntity('knowledge_base', 'kb', 'ws'),
}

it.each([
  ['copy', 'create'],
  ['delete', 'create'],
  ['create', 'copy'],
  ['create', 'delete'],
] as const)(
  'R2 concurrent %s then %s uses workspace-before-list order without an FK/list cycle',
  async (first, second) => {
    let release!: () => void
    state.firstWorkspace = new Promise<void>((resolve) => {
      release = resolve
    })
    const running = operations[first]()
    await vi.waitFor(() => expect(state.events).toContain('1:lock:workspace'))
    const waiting = operations[second]()
    try {
      await vi.waitFor(() => expect(state.events).toContain('2:wait:workspace'))
      expect(state.events).not.toContain('2:lock:list')
      release()
      await Promise.all([running, waiting])
      for (const id of [1, 2]) {
        expect(state.events.indexOf(`${id}:lock:workspace`)).toBeLessThan(
          state.events.indexOf(`${id}:lock:list`)
        )
        expect(state.events.indexOf(`${id}:lock:list`)).toBeLessThan(
          state.events.indexOf(`${id}:commit`)
        )
      }
      expect(state.events.filter((e) => e === 'refresh')).toHaveLength(2)
      if (first === 'delete' || second === 'delete') expect(state.events).toContain('fence-drain')
    } finally {
      release()
    }
  }
)

it('R2 keeps the accepted-review beforeInsert guard under both locks and skips insertion/refresh on rejection', async () => {
  await expect(
    createKnowledgeBase(input, 'request', {
      beforeInsert: () => {
        expect(state.events).toEqual([
          '1:wait:workspace',
          '1:lock:workspace',
          '1:wait:list',
          '1:lock:list',
        ])
        throw new Error('Review base changed')
      },
    })
  ).rejects.toThrow('Review base changed')
  expect(state.inserted).toEqual([])
  expect(state.events).not.toContain('refresh')
  await expect(operations.create()).resolves.toMatchObject({ workspaceId: 'ws', docCount: 0 })
  expect(state.events.indexOf('2:before-insert')).toBeLessThan(state.events.indexOf('2:insert'))
  expect(state.events.indexOf('2:commit')).toBeLessThan(state.events.indexOf('refresh'))
})
