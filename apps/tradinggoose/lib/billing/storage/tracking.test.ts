/** @vitest-environment node */
import { getTableName, type SQL, sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { beforeEach, expect, it, vi } from 'vitest'
import { createDocumentRecords, deleteDocument } from '@/lib/knowledge/documents/service'
import { updateWorkspaceBillingOwner } from '@/lib/workspaces/billing-owner'
import { checkStorageQuota } from './limits'
import { getAccountStorageBytes, withWorkspaceStorage } from './tracking'

const f = vi.hoisted(() => ({
  rows: [] as any[],
  files: [] as any[],
  docs: [] as any[],
  balances: {} as Record<string, number>,
  limits: {} as Record<string, number>,
  events: [] as string[],
  tail: Promise.resolve(),
  enabled: true,
  deleteObjects: vi.fn(),
  store: {} as any,
}))
vi.mock('@tradinggoose/db', async () => {
  const db = {
    select: (...args: any[]) => f.store.select(...args),
    delete: (table: any) => f.store.delete(table),
    transaction: async (write: any) => {
      const before = f.tail
      let release!: () => void
      f.tail = new Promise<void>((resolve) => {
        release = resolve
      })
      await before
      const snapshot = structuredClone({
        rows: f.rows,
        files: f.files,
        docs: f.docs,
        balances: f.balances,
      })
      try {
        const result = await write(f.store)
        f.events.push('commit')
        return result
      } catch (error) {
        Object.assign(f, snapshot)
        f.events.push('rollback')
        throw error
      } finally {
        release()
      }
    },
  }
  return { ...(await import('@tradinggoose/db/schema')), db, organizationAdmissionDb: db }
})
vi.mock('@/lib/knowledge/documents/document-processor', () => ({ processDocument: vi.fn() }))
vi.mock('@/lib/knowledge/documents/storage', () => ({
  deleteKnowledgeDocumentFiles: f.deleteObjects,
}))
vi.mock('@/lib/permissions/utils', () => ({
  getWorkspaceById: async (id: string) => ({ ...f.rows.find((row) => row.id === id) }),
  checkWorkspaceAccess: async (_id: string, userId: string, tx: unknown) => {
    expect(userId).toBe('A')
    expect(tx).toBe(f.store)
    return { canWrite: true }
  },
}))
vi.mock('@/lib/billing/settings', () => ({
  isBillingEnabledForRuntime: async () => f.enabled,
  getBillingGateState: async (store: unknown) => {
    expect(store).toBe(f.store)
    return { billingEnabled: f.enabled }
  },
}))
vi.mock('@/lib/billing/core/subscription', () => ({
  getPersonalEffectiveSubscription: async (userId: string) => ({
    tier: { storageLimitGb: f.limits[userId] / 1024 ** 3 },
  }),
  getActiveSubscriptionForReference: async ({ referenceId }: any) => ({
    tier: { storageLimitGb: f.limits[referenceId] / 1024 ** 3 },
  }),
}))
vi.mock('@/lib/billing/core/billing', () => ({
  getOrganizationSubscription: async () => ({ tier: { ownerType: 'organization' } }),
}))
vi.mock('@/lib/billing/tiers', () => ({ isOrganizationSubscription: () => true }))
vi.mock('@/lib/yjs/server/snapshot-bridge', () => ({
  runYjsDrainFencedTransaction: async (_target: any, write: any, tx: any) => {
    f.events.push('fence')
    return write(tx)
  },
}))
vi.mock('@/lib/workspaces/access-revocation', () => ({
  revokeWorkspaceExecutions: async () => [],
  drainRevokedExecutions: async () => {},
}))
const params = (condition: SQL) => new PgDialect().sqlToQuery(condition).params
const owner = (row: any) => row.billingOwnerOrganizationId ?? row.billingOwnerUserId
function mockStore() {
  return {
    execute: async (condition: SQL) => {
      expect(params(condition)[0]).toBe(1910620202)
      f.events.push('organization')
    },
    select: (selection?: any) => {
      let table: any
      let condition: SQL
      let locked = false
      let groups: any[] = []
      const query: any = {
        from: (value: any) => {
          table = value
          return query
        },
        innerJoin: () => query,
        where: (value: SQL) => {
          condition = value
          return query
        },
        orderBy: () => query,
        limit: () => query,
        groupBy: (...values: any[]) => {
          groups = values
          return query
        },
        for: () => {
          locked = true
          return query
        },
        as: () => ({ storedDocuments: true, condition, groups, bytes: sql`bytes` }),
        then: async (resolve: any, reject: any) => {
          try {
            const name = table.storedDocuments ? 'stored_documents' : getTableName(table)
            const values = condition ? params(condition) : []
            let result: any[] = []
            if (name === 'workspace') {
              if (locked) f.events.push('workspace')
              result = f.rows.filter((row) => values.includes(row.id)).map((row) => ({ ...row }))
            } else if (name === 'knowledge_base')
              result = [{ id: values[0], workspaceId: String(values[0]).replace('kb-', '') }]
            else if (name === 'document')
              result = f.docs.filter((doc) => values.includes(doc.id) && !doc.deletedAt)
            else if (name === 'member') result = [{ role: 'owner' }]
            else if (name === 'organization' || name === 'user_stats') {
              if (locked) f.events.push(`account:${name}:${values[0]}`)
              result = [{ bytes: f.balances[String(values[0])] }]
            } else if (name === 'workspace_file') {
              const key = String(values[1])
              result = [
                {
                  bytes: f.files
                    .filter(
                      (file) => owner(f.rows.find((row) => row.id === file.workspaceId)) === key
                    )
                    .reduce((sum, file) => sum + file.size, 0),
                },
              ]
            } else if (name === 'stored_documents') {
              const compiled = new PgDialect().sqlToQuery(table.condition)
              expect(compiled.sql).toContain('"knowledge_base"."deleted_at" is null')
              expect(compiled.sql).toContain('"document"."deleted_at" is null')
              expect(compiled.sql).toContain("like 'data:%'")
              expect(new PgDialect().sqlToQuery(table.groups[1]).sql).toBe(
                'case when "document"."file_url" like \'data:%\' then "document"."id" end'
              )
              const key = String(compiled.params[1])
              const refs = new Map<string, number>()
              for (const doc of f.docs)
                if (
                  !doc.deletedAt &&
                  !doc.baseDeletedAt &&
                  (doc.fileUrl.startsWith('data:') || doc.fileUrl.includes('/api/files/serve/')) &&
                  owner(f.rows.find((row) => row.id === doc.workspaceId)) === key
                ) {
                  const key = doc.fileUrl.startsWith('data:') ? doc.id : doc.fileUrl
                  refs.set(key, Math.max(refs.get(key) ?? 0, doc.fileSize))
                }
              result = [{ bytes: [...refs.values()].reduce((a, b) => a + b, 0) }]
            } else throw new Error(`Unexpected read: ${name} ${Object.keys(selection ?? {})}`)
            return resolve(result)
          } catch (error) {
            if (reject) return reject(error)
            throw error
          }
        },
      }
      return query
    },
    insert: (table: any) => ({
      values: async (values: any[]) => {
        expect(getTableName(table)).toBe('document')
        f.docs.push(
          ...values.map((value) => ({
            ...value,
            workspaceId: value.knowledgeBaseId.replace('kb-', ''),
          }))
        )
      },
    }),
    update: (table: any) => ({
      set: (values: any) => ({
        where: (condition: SQL) => {
          const write = () => {
            const id = String(params(condition)[0])
            if (getTableName(table) === 'workspace') {
              Object.assign(
                f.rows.find((row) => row.id === id),
                values
              )
              return [{ ...f.rows.find((row) => row.id === id) }]
            }
            f.balances[id] += Number(params(values.storageUsedBytes)[0])
            return []
          }
          return {
            then: (resolve: any) => Promise.resolve(write()).then(resolve),
            returning: async () => write(),
          }
        },
      }),
    }),
    delete: (table: any) => ({
      where: (condition: SQL) => {
        const write = () => {
          if (getTableName(table) !== 'document') return []
          const ids = params(condition)
          const removed = f.docs.filter((doc) => ids.includes(doc.id) && !doc.deletedAt)
          f.docs = f.docs.filter((doc) => !removed.includes(doc))
          return removed
        }
        return {
          then: (resolve: any) => Promise.resolve(write()).then(resolve),
          returning: async () => write(),
        }
      },
    }),
  }
}
const personal = { type: 'user' as const, userId: 'A' }
const team = { type: 'organization' as const, organizationId: 'team' }
const move = (id = 'w1') =>
  updateWorkspaceBillingOwner({ actingUserId: 'A', workspaceId: id, billingOwner: team })
const release = () =>
  updateWorkspaceBillingOwner({
    actingUserId: 'B',
    workspaceId: 'w1',
    sourceOrganizationId: 'team',
    billingOwner: personal,
  })
beforeEach(() => {
  f.rows = ['w1', 'w2'].map((id) => ({
    id,
    ownerId: 'A',
    billingOwnerType: 'user',
    billingOwnerUserId: 'A',
    billingOwnerOrganizationId: null,
  }))
  f.files = []
  f.docs = []
  f.balances = { A: 0, team: 0 }
  f.limits = { A: 100, team: 100 }
  f.events = []
  f.tail = Promise.resolve()
  f.enabled = true
  f.deleteObjects.mockReset()
  f.store = mockStore()
})
function storedDoc(workspaceId: string, fileUrl = '/api/files/serve/shared') {
  return { workspaceId, fileUrl, fileSize: 20 }
}
it('A16 counts live stored file references once per account across workspaces, excluding deleted and external records', async () => {
  f.docs = [
    storedDoc('w1'),
    storedDoc('w2'),
    { ...storedDoc('w1', '/api/files/serve/deleted'), deletedAt: new Date() },
    { ...storedDoc('w1', '/api/files/serve/deleted-base'), baseDeletedAt: new Date() },
    storedDoc('w1', 'https://external.test/file'),
  ]
  expect(await getAccountStorageBytes(f.store, personal)).toBe(20)
  f.balances.A = 20
  await withWorkspaceStorage(['w1'], async () => {
    f.docs = f.docs.filter((doc) => doc.workspaceId !== 'w1')
  })
  expect(f.balances.A).toBe(20)
  await withWorkspaceStorage(['w2'], async () => {
    f.docs = []
  })
  expect(f.balances.A).toBe(0)
})
it('A14 moves current bytes on import/release and deletion debits the current account', async () => {
  await withWorkspaceStorage(['w1'], async () => {
    f.files.push({ workspaceId: 'w1', size: 40 })
  })
  await move()
  expect(f.balances).toEqual({ A: 0, team: 40 })
  f.limits.A = 10
  await release()
  expect(f.balances).toEqual({ A: 40, team: 0 })
  expect((await checkStorageQuota('A', 1, 'w1')).allowed).toBe(false)
  await withWorkspaceStorage(['w1'], async () => {
    f.files = []
  })
  expect(f.balances).toEqual({ A: 0, team: 0 })
})
it('A15 a held upload transaction commits before import, then delete uses the imported scope', async () => {
  let unblock!: () => void
  const uploaded = withWorkspaceStorage(['w1'], async () => {
    f.files.push({ workspaceId: 'w1', size: 40 })
    await new Promise<void>((resolve) => {
      unblock = resolve
    })
  })
  await vi.waitFor(() => expect(f.files).toHaveLength(1))
  const importing = move()
  expect(f.rows[0].billingOwnerType).toBe('user')
  unblock()
  await uploaded
  await importing
  expect(f.balances).toEqual({ A: 0, team: 40 })
  await withWorkspaceStorage(['w1'], async () => {
    f.files = []
  })
  expect(f.balances).toEqual({ A: 0, team: 0 })
  const transferOrder = f.events.slice(f.events.indexOf('organization'))
  expect(transferOrder.slice(0, 5)).toEqual([
    'organization',
    'fence',
    'workspace',
    'account:organization:team',
    'account:user_stats:A',
  ])
})
it('A15 two workspace imports competing for remaining team storage admit only the fitting transfer', async () => {
  f.files = [
    { workspaceId: 'w1', size: 40 },
    { workspaceId: 'w2', size: 40 },
  ]
  f.balances.A = 80
  f.limits.team = 60
  const results = await Promise.allSettled([move('w1'), move('w2')])
  expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected'])
  expect(f.balances).toEqual({ A: 40, team: 40 })
  expect(f.rows.map((row) => row.billingOwnerType)).toEqual(['organization', 'user'])
})
it('A15 knowledge create/copy/delete deltas follow transfers and roll back records on quota rejection', async () => {
  await withWorkspaceStorage(['w1'], async () => {
    f.docs.push(storedDoc('w1'))
  })
  await move()
  await withWorkspaceStorage(['w2'], async () => {
    f.docs.push(storedDoc('w2', '/api/files/serve/copy'))
  })
  expect(f.balances).toEqual({ A: 20, team: 20 })
  await release()
  expect(f.balances).toEqual({ A: 40, team: 0 })
  f.limits.A = 40
  await expect(
    withWorkspaceStorage(['w1'], async () => {
      f.docs.push(storedDoc('w1', '/api/files/serve/excess'))
    })
  ).rejects.toThrow('Storage limit exceeded')
  expect(f.docs).toHaveLength(2)
  expect(f.balances.A).toBe(40)
  await withWorkspaceStorage(['w1'], async () => {
    f.docs = f.docs.filter((doc) => doc.workspaceId !== 'w1')
  })
  expect(f.balances.A).toBe(20)
})
it('A16 transferring a workspace with a shared reference charges each current scope once', async () => {
  f.docs = [storedDoc('w1'), storedDoc('w2')]
  f.balances.A = 20
  await move()
  expect(f.balances).toEqual({ A: 20, team: 20 })
  await release()
  expect(f.balances).toEqual({ A: 20, team: 0 })
})

const inline = () => {
  const content = '¡búho 🦉'
  return {
    filename: 'inline.txt',
    fileUrl: `data:text/plain;base64,${Buffer.from(content).toString('base64')}`,
    fileSize: Buffer.byteLength(content, 'utf8'),
    mimeType: 'text/plain',
  }
}
it('D2 actual inline document creation enforces exhausted quota and rolls records/counters back', async () => {
  f.limits.A = inline().fileSize
  await createDocumentRecords([inline()], 'kb-w1', 'request', 'A')
  expect(f.balances.A).toBe(inline().fileSize)
  await expect(createDocumentRecords([inline()], 'kb-w1', 'request', 'A')).rejects.toThrow(
    'Storage limit exceeded'
  )
  expect(f.docs).toHaveLength(1)
  expect(f.balances.A).toBe(inline().fileSize)
  expect(f.events.at(-1)).toBe('rollback')
})
it('D2 identical live inline rows count independently alongside shared physical references and deleted/external exclusions', async () => {
  f.docs = [
    storedDoc('w1'),
    storedDoc('w2'),
    storedDoc('w1', 'https://external.test/file'),
    { ...inline(), id: 'deleted', workspaceId: 'w1', deletedAt: new Date() },
    { ...inline(), id: 'deleted-base', workspaceId: 'w1', baseDeletedAt: new Date() },
  ]
  f.balances.A = 20
  await createDocumentRecords([inline(), inline()], 'kb-w1', 'request', 'A')
  expect(new Set(f.docs.filter((doc) => doc.knowledgeBaseId).map((doc) => doc.id)).size).toBe(2)
  expect(await getAccountStorageBytes(f.store, personal)).toBe(20 + 2 * inline().fileSize)
  expect(f.balances.A).toBe(20 + 2 * inline().fileSize)
  await move()
  expect(f.balances).toEqual({ A: 20, team: 20 + 2 * inline().fileSize })
  f.limits.A = 0
  await release()
  expect(f.balances).toEqual({ A: 20 + 2 * inline().fileSize, team: 0 })
  await withWorkspaceStorage(['w1'], async () => {
    f.docs.find((doc) => doc.knowledgeBaseId).deletedAt = new Date()
  })
  expect(f.balances.A).toBe(20 + inline().fileSize)
  const live = f.docs.find((doc) => doc.knowledgeBaseId && !doc.deletedAt)
  await deleteDocument(live.id, 'request')
  expect(f.deleteObjects).toHaveBeenCalledWith([])
  expect(f.balances.A).toBe(20)
})
it('D2 inline import rejects insufficient destination capacity without moving ownership or bytes', async () => {
  await createDocumentRecords([inline(), inline()], 'kb-w1', 'request', 'A')
  f.limits.team = inline().fileSize
  await expect(move()).rejects.toThrow('Team storage limit exceeded')
  expect(f.rows[0].billingOwnerType).toBe('user')
  expect(f.balances).toEqual({ A: 2 * inline().fileSize, team: 0 })
})
