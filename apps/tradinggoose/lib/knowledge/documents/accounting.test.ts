/** @vitest-environment node */
import { document, knowledgeBase, pendingExecution } from '@tradinggoose/db/schema'
import { PgDialect } from 'drizzle-orm/pg-core'
import { beforeEach, expect, it, vi } from 'vitest'
import { copyKnowledgeBaseToWorkspace } from '../service'
import { createDocumentRecords, deleteDocument } from './service'

const state = vi.hoisted(() => ({
  docs: [] as any[],
  bases: [] as any[],
  events: [] as string[],
  locked: false,
  beforeStorage: async () => {},
  canWrite: true,
  scope: 'team',
  charges: [] as string[],
  rejectCommit: false,
  deletedFiles: vi.fn(),
  copiedFile: vi.fn(),
  refresh: vi.fn(),
}))
vi.mock('@/lib/knowledge/documents/document-processor', () => ({ processDocument: vi.fn() }))
vi.mock('@/lib/yjs/server/snapshot-bridge', () => ({ refreshEntityListSession: state.refresh }))
vi.mock('@/lib/permissions/utils', () => ({
  getUserEntityPermissions: async () => 'admin',
  checkWorkspaceAccess: async (_id: string, userId: string, tx: unknown) => {
    expect(userId).toBe('actor')
    expect(state.locked).toBe(true)
    expect(tx).toBe((await import('@tradinggoose/db')).db)
    return { canWrite: state.canWrite }
  },
}))
vi.mock('@/lib/knowledge/documents/storage', () => ({
  deleteKnowledgeDocumentFiles: state.deletedFiles,
  copyKnowledgeDocumentFile: state.copiedFile,
}))
vi.mock('@/lib/billing/storage', () => ({
  withWorkspaceStorage: async (ids: string[], write: (tx: any) => unknown) => {
    expect(ids).toEqual(['ws'])
    await state.beforeStorage()
    const snapshot = structuredClone({ docs: state.docs, bases: state.bases })
    state.events.push('workspace-account-lock')
    state.locked = true
    try {
      const value = await write((await import('@tradinggoose/db')).db)
      if (state.rejectCommit) throw new Error('Storage limit exceeded')
      state.charges.push(state.scope)
      state.events.push('commit')
      return value
    } catch (error) {
      Object.assign(state, snapshot)
      state.events.push('rollback')
      throw error
    } finally {
      state.locked = false
    }
  },
}))
vi.mock('@tradinggoose/db', () => ({
  db: {
    select: () => {
      let table: unknown
      let condition: any
      let joined = false
      const read = () => {
        const params = new PgDialect().sqlToQuery(condition).params
        if (table === knowledgeBase) return state.bases.filter((row) => params.includes(row.id))
        if (table === document)
          return state.docs.filter((row) =>
            joined
              ? params.includes(row.fileUrl) && !row.deletedAt
              : params.includes(row.id) || params.includes(row.knowledgeBaseId)
          )
        return []
      }
      const q: any = {
        from: (t: unknown) => {
          table = t
          return q
        },
        innerJoin: () => {
          joined = true
          return q
        },
        where: (c: any) => {
          condition = c
          return q
        },
        limit: async () => read(),
        then: (resolve: any) => Promise.resolve(read()).then(resolve),
      }
      return q
    },
    insert: (table: unknown) => ({
      values: async (input: any) => {
        expect(state.locked).toBe(true)
        state.events.push('insert')
        const rows = Array.isArray(input) ? input : [input]
        if (table === document) state.docs.push(...rows)
        if (table === knowledgeBase) state.bases.push(...rows)
      },
    }),
    execute: async () => {
      expect(state.locked).toBe(true)
      state.events.push('entity-list-lock')
    },
    delete: (table: unknown) => ({
      where: (condition: any) => {
        const remove = () => {
          if (table === pendingExecution) {
            expect(state.locked).toBe(false)
            return []
          }
          expect(state.locked).toBe(true)
          const ids = new PgDialect().sqlToQuery(condition).params
          if (table !== document) return []
          const removed = state.docs.filter((row) => ids.includes(row.id))
          state.docs = state.docs.filter((row) => !ids.includes(row.id))
          return removed
        }
        return {
          returning: async () => remove(),
          then: (resolve: any) => Promise.resolve(remove()).then(resolve),
        }
      },
    }),
  },
}))
beforeEach(() => {
  vi.clearAllMocks()
  state.docs = []
  state.bases = [{ id: 'kb', workspaceId: 'ws', name: 'Source' }]
  state.events = []
  state.locked = false
  state.beforeStorage = async () => {}
  state.canWrite = true
  state.scope = 'team'
  state.charges = []
  state.rejectCommit = false
  state.deletedFiles.mockImplementation(async (urls) => {
    expect(state.locked).toBe(false)
    if (urls.length) state.events.push('delete-object')
  })
  state.copiedFile.mockImplementation(async () => {
    expect(state.locked).toBe(false)
    state.events.push('copy-object')
    return '/api/files/serve/copied'
  })
})
const input = {
  filename: 'file.pdf',
  fileUrl: '/api/files/serve/shared',
  fileSize: 40,
  mimeType: 'application/pdf',
}
it.each(['transfer', 'release', 'revocation'])(
  'B1 rejects document and tag creation when %s removes actor access while waiting for storage locks',
  async (change) => {
    let reached!: () => void
    let unlock!: () => void
    const waiting = new Promise<void>((resolve) => {
      reached = resolve
    })
    const acquired = new Promise<void>((resolve) => {
      unlock = resolve
    })
    state.beforeStorage = async () => {
      reached()
      await acquired
    }
    const creating = createDocumentRecords(
      [
        {
          ...input,
          documentTagsData: JSON.stringify([
            { tagName: 'Department', value: 'Research', fieldType: 'text' },
          ]),
        },
      ],
      'kb',
      'request',
      'actor'
    )
    await waiting
    state.canWrite = false
    state.scope = change === 'release' ? 'user' : 'new-team'
    const rejected = expect(creating).rejects.toThrow('Write access to workspace required')
    unlock()
    await rejected
    expect(state.docs).toEqual([])
    expect(state.charges).toEqual([])
    expect(state.events).toEqual(['workspace-account-lock', 'rollback'])
  }
)
it('A15 creates knowledge records only inside the current storage transaction and rolls back a quota failure', async () => {
  const created = await createDocumentRecords([input], 'kb', 'request', 'actor')
  expect(state.docs[0].id).toBe(created[0].documentId)
  expect(state.events).toEqual(['workspace-account-lock', 'insert', 'commit'])
  state.rejectCommit = true
  await expect(createDocumentRecords([input], 'kb', 'request', 'actor')).rejects.toThrow(
    'Storage limit exceeded'
  )
  expect(state.docs).toHaveLength(1)
})
it('A16 deletes a physical file only after the last live knowledge reference commits', async () => {
  state.docs = ['one', 'two'].map((id) => ({
    ...input,
    id,
    knowledgeBaseId: 'kb',
    deletedAt: null,
  }))
  await deleteDocument('one', 'request')
  expect(state.deletedFiles).toHaveBeenLastCalledWith([])
  expect(state.docs).toHaveLength(1)
  await deleteDocument('two', 'request')
  expect(state.deletedFiles).toHaveBeenLastCalledWith([input.fileUrl])
  expect(state.docs).toHaveLength(0)
  expect(state.events.slice(-2)).toEqual(['commit', 'delete-object'])
})
it.each([false, true])(
  'A15 copies outside accounting locks and commits or cleans up the same storage transaction (quota failure: %s)',
  async (reject) => {
    state.rejectCommit = reject
    state.docs = [
      { ...input, id: 'source-doc', knowledgeBaseId: 'kb', processingStatus: 'completed' },
    ]
    const copying = copyKnowledgeBaseToWorkspace('kb', 'ws', 'actor', 'request')
    if (reject) {
      await expect(copying).rejects.toThrow('Storage limit exceeded')
      expect(state.docs).toHaveLength(1)
      expect(state.deletedFiles).toHaveBeenCalledWith(['/api/files/serve/copied'])
      expect(state.events.at(-1)).toBe('delete-object')
    } else {
      await expect(copying).resolves.toMatchObject({ docCount: 1, workspaceId: 'ws' })
      expect(state.docs).toHaveLength(2)
    }
    expect(state.events.slice(0, 3)).toEqual([
      'copy-object',
      'workspace-account-lock',
      'entity-list-lock',
    ])
  }
)

it.each(['release', 'transfer', 'revocation'])(
  'C1 copy denies records and charges after %s removes target write access during object I/O',
  async (change) => {
    state.docs = [
      { ...input, id: 'source-doc', knowledgeBaseId: 'kb', processingStatus: 'completed' },
    ]
    let finish!: (url: string) => void
    state.copiedFile.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve
        })
    )
    const copying = copyKnowledgeBaseToWorkspace('kb', 'ws', 'actor', 'request')
    const denied = expect(copying).rejects.toThrow('User does not have permission')
    await vi.waitFor(() => expect(state.copiedFile).toHaveBeenCalledOnce())
    state.canWrite = false
    state.scope =
      change === 'release' ? 'retained-owner' : change === 'transfer' ? 'other-team' : 'team'
    finish('/api/files/serve/copied')
    await denied
    expect(state.bases).toHaveLength(1)
    expect(state.docs).toHaveLength(1)
    expect(state.charges).toEqual([])
    expect(state.deletedFiles).toHaveBeenCalledExactlyOnceWith(['/api/files/serve/copied'])
    expect(state.events).toEqual(['workspace-account-lock', 'rollback', 'delete-object'])
    expect(state.refresh).not.toHaveBeenCalled()
  }
)

it.each(['data:text/plain;base64,aGVsbG8=', 'data:text/plain,/api/files/serve/inline-content'])(
  'D2 deleting inline content never selects an object-storage deletion: %s',
  async (fileUrl) => {
    state.docs = [{ ...input, id: 'inline', knowledgeBaseId: 'kb', fileUrl }]
    await deleteDocument('inline', 'request')
    expect(state.docs).toHaveLength(0)
    expect(state.deletedFiles).toHaveBeenCalledWith([])
  }
)
