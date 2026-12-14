import { AsyncLocalStorage } from 'node:async_hooks'
import { EventEmitter } from 'node:events'
import type { Mastra } from '@mastra/core/mastra'
import type { PostgresStore } from '@mastra/pg'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const fixture = vi.hoisted(() => ({
  memoryInit: vi.fn(),
  workflowInit: vi.fn(),
  blobInit: vi.fn(),
  end: vi.fn(),
  query: vi.fn(async () => ({ rows: [] as unknown[] })),
  release: vi.fn(),
  connect: vi.fn(),
  poolCreated: vi.fn(),
  createAgent: vi.fn(),
}))
vi.mock('pg', async (importOriginal) => {
  const { EventEmitter } = await import('node:events')
  const { defaults, escapeIdentifier } = await importOriginal<typeof import('pg')>()
  class Pool extends EventEmitter {
    constructor(options: unknown) {
      super()
      fixture.poolCreated(options)
    }
    end = fixture.end
    connect = fixture.connect
    query = fixture.query
  }
  const pg = { Pool, defaults, escapeIdentifier }
  return { ...pg, default: pg }
})
vi.mock('@/lib/copilot/agent/agent', () => ({ createCopilotAgent: fixture.createAgent }))

let runtime: typeof import('./runtime')
let postgres: typeof import('@mastra/pg')
const processRuntime = globalThis as typeof globalThis & {
  __studioMastraRuntime?: Promise<{ mastra: Mastra }>
}
beforeEach(async () => {
  processRuntime.__studioMastraRuntime = undefined
  vi.resetModules()
  vi.clearAllMocks()
  fixture.memoryInit.mockResolvedValue(undefined)
  fixture.workflowInit.mockResolvedValue(undefined)
  fixture.blobInit.mockResolvedValue(undefined)
  fixture.end.mockResolvedValue(undefined)
  fixture.connect.mockResolvedValue({ query: fixture.query, release: fixture.release })
  postgres = await import('@mastra/pg')
  vi.spyOn(postgres.MemoryPG.prototype, 'init').mockImplementation(fixture.memoryInit)
  vi.spyOn(postgres.WorkflowsPG.prototype, 'init').mockImplementation(fixture.workflowInit)
  vi.spyOn(postgres.BlobsPG.prototype, 'init').mockImplementation(fixture.blobInit)
  vi.stubEnv('DATABASE_URL', 'postgresql:///studio_test?user=studio')
  vi.stubEnv('REDIS_URL', '')
  const { Agent } = await import('@mastra/core/agent')
  fixture.createAgent.mockImplementation(
    (memory) =>
      new Agent({ id: 'copilot', name: 'Copilot', instructions: '', model: 'openai/test', memory })
  )
  runtime = await import('./runtime')
})
afterEach(async () => {
  await (await processRuntime.__studioMastraRuntime)?.mastra.shutdown()
  vi.restoreAllMocks()
  processRuntime.__studioMastraRuntime = undefined
  vi.unstubAllEnvs()
})

it('initializes native memory, workflow and blob domains on one shared pool', async () => {
  const [first, second] = await Promise.all([runtime.getMastra(), runtime.getMastra()])
  const storage = first.getStorage() as PostgresStore
  const { BackgroundTasksInMemory } = await import('@mastra/core/storage')
  expect(first).toBe(second)
  expect(fixture.createAgent).not.toHaveBeenCalled()
  const [copilot, sameCopilot] = await Promise.all([
    runtime.getCopilotAgent(),
    runtime.getCopilotAgent(),
  ])
  expect(copilot).toBe(sameCopilot)
  expect(copilot).toBe(first.getAgent('copilot'))
  expect(fixture.createAgent).toHaveBeenCalledOnce()
  expect(await first.getAgent('copilot').getMemory()).toBe(await runtime.getAgentMemory())
  expect(fixture.createAgent).toHaveBeenCalledWith(await runtime.getAgentMemory())
  expect((await runtime.getAgentMemory()).getConfig().options).toMatchObject({ lastMessages: 10 })
  expect((await runtime.getAgentMemory()).getConfig().options?.messageHistory).toBeUndefined()
  expect(storage).toBeInstanceOf(postgres.PostgresStore)
  expect(
    Object.entries(storage.stores!)
      .filter(([, value]) => value)
      .map(([name]) => name)
  ).toEqual(['memory', 'workflows', 'blobs', 'backgroundTasks'])
  expect(storage.stores.backgroundTasks).toBeInstanceOf(BackgroundTasksInMemory)
  expect(fixture.memoryInit).toHaveBeenCalledOnce()
  expect(fixture.workflowInit).toHaveBeenCalledOnce()
  expect(fixture.blobInit).toHaveBeenCalledOnce()
  expect(fixture.connect).toHaveBeenCalledOnce()
  expect(fixture.release).toHaveBeenCalledOnce()
  expect(await runtime.getNativeMemoryStore()).toBe(storage.stores.memory)
  expect(await runtime.getNativeWorkflowsStore()).toBe(storage.stores.workflows)
  expect(await runtime.getNativeBlobStore()).toBe(storage.stores.blobs)
  expect(fixture.poolCreated).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ database: 'studio_test', user: 'studio' })
  )
  expect(fixture.end).not.toHaveBeenCalled()
  expect(first.recoveryConfig).toMatchObject({ workflows: 'off', durableAgents: 'off' })
})
it('saves a thread title without reading or rewriting the admitted Copilot job', async () => {
  const memory = await runtime.getNativeMemoryStore()
  fixture.query.mockClear().mockResolvedValueOnce({
    rows: [
      {
        id: 'thread',
        resourceId: 'user',
        title: 'Initial title',
        metadata: { copilotJob: { id: 'newly-admitted-job' } },
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ],
  })
  await memory.updateThread({ id: 'thread', title: 'Initial title' })
  expect(fixture.query).toHaveBeenCalledOnce()
  expect(fixture.query).toHaveBeenCalledWith(
    expect.stringMatching(/^\s*UPDATE[\s\S]*\btitle\s*=/),
    expect.arrayContaining(['Initial title', 'thread'])
  )
  expect(fixture.query).not.toHaveBeenCalledWith(
    expect.stringMatching(/\bmetadata"?\s*=/),
    expect.any(Array)
  )
})
it.each(['memoryInit', 'workflowInit', 'blobInit'] as const)(
  'recovers a wrapped PostgreSQL deadlock in %s through native initialization',
  async (domain) => {
    fixture[domain].mockRejectedValueOnce(
      new Error('Schema update failed', {
        cause: Object.assign(new Error('deadlock detected'), { code: '40P01' }),
      })
    )
    await expect(runtime.getMastra()).resolves.toBeDefined()
    expect(fixture[domain]).toHaveBeenCalledTimes(2)
    expect(fixture.connect).toHaveBeenCalledOnce()
    expect(fixture.release).toHaveBeenCalledOnce()
    expect(fixture.end).not.toHaveBeenCalled()
  }
)
it('keeps native in-process transport and the active runtime across module reloads', async () => {
  const url = 'redis://localhost:6379'
  vi.stubEnv('REDIS_URL', url)
  const mastra = await runtime.getMastra()
  vi.resetModules()
  const reloaded = await import('./runtime')
  expect(await reloaded.getMastra()).toBe(mastra)
  const { EventEmitterPubSub } = await import('@mastra/core/events')
  expect(mastra.pubsub).toBeInstanceOf(EventEmitterPubSub)
  expect(mastra.pubsub).toBeDefined()
  expect(fixture.poolCreated).toHaveBeenCalledOnce()
  expect(fixture.createAgent).not.toHaveBeenCalled()
})
it.each(['08006', '40P01'])(
  'releases connections after initialization fails with %s and permits another attempt',
  async (code) => {
    const attempts = code === '40P01' ? 3 : 1
    for (let attempt = 0; attempt < attempts; attempt++)
      fixture.memoryInit.mockRejectedValueOnce(
        Object.assign(new Error('database unavailable'), { code })
      )
    await expect(runtime.getMastra()).rejects.toThrow('database unavailable')
    expect(fixture.memoryInit).toHaveBeenCalledTimes(attempts)
    expect(fixture.release).toHaveBeenCalledOnce()
    expect(fixture.end).toHaveBeenCalledOnce()
    await expect(runtime.getMastra()).resolves.toBeDefined()
    expect(fixture.poolCreated).toHaveBeenCalledTimes(2)
  }
)
it('handles idle and transactional client errors through the native pool guards', async () => {
  const mastra = await runtime.getMastra()
  const storage = mastra.getStorage() as PostgresStore
  const error = new Error('Connection disconnected')
  const client = Object.assign(new EventEmitter(), {
    query: fixture.query,
    release: fixture.release,
  })
  fixture.connect.mockResolvedValueOnce(client)
  storage.pool.emit('connect', client)
  storage.pool.emit('acquire', client)
  await expect(
    storage.db.tx(async () => {
      expect(() => client.emit('error', error)).not.toThrow()
      throw error
    })
  ).rejects.toBe(error)
  expect(fixture.query).toHaveBeenCalledWith('ROLLBACK')
  storage.pool.emit('release', undefined, client)
  expect(() => storage.pool.emit('error', error)).not.toThrow()
  expect(await runtime.getMastra()).toBe(mastra)
  expect(fixture.poolCreated).toHaveBeenCalledOnce()
  expect(fixture.end).not.toHaveBeenCalled()
})
it.each([{ generation: 2, ownerId: 'owner' }, { generation: 1, ownerId: 'successor' }, null])(
  'rejects thread deletion before mutation when the current fence is %j',
  async (current) => {
    await runtime.getMastra()
    const { isRunFenceConflictError } = await import('@mastra/core/storage')
    const query = vi.fn(async (sql: string) => ({
      rows: sql.includes('FOR SHARE') && current ? [current] : [],
    }))
    fixture.connect.mockResolvedValueOnce({ query, release: fixture.release })
    const cleanup = vi.fn()
    await expect(
      runtime.deleteNativeThread(
        'thread',
        { runId: 'claim', generation: 1, ownerId: 'owner' },
        cleanup
      )
    ).rejects.toSatisfy(isRunFenceConflictError)
    expect(query.mock.calls.map(([sql]) => sql)).toEqual([
      'BEGIN',
      expect.stringMatching(/SELECT generation,.*ownerId.*mastra_memory_run_fences.*FOR SHARE/s),
      'ROLLBACK',
    ])
    expect(cleanup).not.toHaveBeenCalled()
  }
)
it.each([false, true])(
  'shares native thread deletion and replay/receipt cleanup in one transaction (cleanup fails: %s)',
  async (fails) => {
    const mastra = await runtime.getMastra()
    const clearTopic = vi.spyOn(mastra.pubsub, 'clearTopic')
    const fence = { runId: 'claim', generation: 1, ownerId: 'owner' }
    const query = vi.fn(async (sql: string) => ({ rows: sql.includes('FOR SHARE') ? [fence] : [] }))
    fixture.query.mockClear().mockResolvedValueOnce({
      rows: [{ id: 'thread', resourceId: 'resource', title: 'Conversation', metadata: {} }],
    })
    fixture.connect.mockClear().mockResolvedValueOnce({ query, release: fixture.release })
    fixture.release.mockClear()
    const deletion = runtime.deleteNativeThread('thread', fence, async (tx) => {
      await tx.none('DELETE FROM "mastra"."mastra_skill_blobs" WHERE hash = ANY($1::text[])', [
        ['hash'],
      ])
      await tx.none('DELETE FROM verification WHERE identifier = $1', ['claim'])
      if (fails) throw new Error('Cleanup unavailable')
    })
    if (fails) await expect(deletion).rejects.toThrow()
    else await deletion
    expect(query.mock.calls.map(([sql]) => sql)).toEqual([
      'BEGIN',
      expect.stringMatching(/SELECT generation,.*ownerId.*mastra_memory_run_fences.*FOR SHARE/s),
      expect.stringMatching(/DELETE FROM .*mastra_messages.*thread_id/),
      expect.stringContaining('FROM pg_tables'),
      expect.stringMatching(/DELETE FROM .*mastra_threads.*id/),
      'DELETE FROM "mastra"."mastra_skill_blobs" WHERE hash = ANY($1::text[])',
      'DELETE FROM verification WHERE identifier = $1',
      fails ? 'ROLLBACK' : 'COMMIT',
    ])
    expect(fixture.connect).toHaveBeenCalledOnce()
    expect(fixture.release).toHaveBeenCalledOnce()
    expect(fixture.end).not.toHaveBeenCalled()
    expect(clearTopic).toHaveBeenCalledTimes(fails ? 0 : 1)
    if (!fails) {
      expect(clearTopic).toHaveBeenCalledWith('agent.thread-stream.resource%00thread')
      expect(fixture.query).toHaveBeenLastCalledWith(
        expect.stringContaining('DELETE FROM "mastra"."mastra_observational_memory"'),
        ['thread:thread']
      )
    }
    expect(fixture.poolCreated).toHaveBeenCalledOnce()
    expect(fixture.memoryInit).toHaveBeenCalledOnce()
  }
)
it('keeps shared storage available when Copilot registration fails', async () => {
  const mastra = await runtime.getMastra()
  fixture.createAgent.mockImplementationOnce(() => {
    throw new Error('agent unavailable')
  })
  await expect(runtime.getCopilotAgent()).rejects.toThrow('agent unavailable')
  expect(fixture.end).not.toHaveBeenCalled()
  expect(await runtime.getMastra()).toBe(mastra)
  expect(await runtime.getCopilotAgent()).toBe(mastra.getAgent('copilot'))
  expect(fixture.poolCreated).toHaveBeenCalledOnce()
})

it.each([
  { operation: 'put', failure: undefined },
  { operation: 'put', failure: 'reference' },
  { operation: 'put', failure: 'payload' },
  { operation: 'delete', failure: undefined },
  { operation: 'delete', failure: 'payload' },
] as const)(
  'atomically updates native thread metadata and blob $operation (failure: $failure)',
  async ({ operation, failure }) => {
    await runtime.getMastra()
    const memory = await runtime.getNativeMemoryStore()
    const { RunFenceConflictError, setRunFenceContext } = await import('@mastra/core/storage')
    const fence = { runId: 'claim', generation: 1, ownerId: 'owner' }
    const rejected = new RunFenceConflictError(fence, 'updateThread')
    const thread = {
      id: 'thread',
      resourceId: 'resource',
      title: '',
      metadata: {},
      createdAt: new Date(),
      updatedAt: new Date(),
    }
    const query = vi.fn(async (sql: string) => {
      if (failure === 'reference' && sql.includes('FOR SHARE')) throw rejected
      if (failure === 'payload' && sql.includes('mastra_skill_blobs'))
        throw new Error('Blob write failed')
      return { rows: sql.includes('FOR SHARE') ? [fence] : [thread], rowCount: 1 }
    })
    fixture.connect.mockClear().mockResolvedValueOnce({ query, release: fixture.release })
    fixture.query.mockClear()
    const write = vi.fn(
      async (blobs: Pick<InstanceType<typeof postgres.BlobsPG>, 'put' | 'delete'>) => {
        if (operation === 'put')
          await blobs.put({ hash: 'hash', content: 'payload', size: 7, createdAt: new Date() })
        else await blobs.delete('hash')
      }
    )
    const context = new AsyncLocalStorage<
      import('@mastra/core/storage').RunFenceScope | undefined
    >()
    const updating = setRunFenceContext({
      current: () => context.getStore(),
      run: (scope, operation) => context.run(scope, operation),
    }).run({ fenceFor: (store) => (store === memory ? fence : undefined) }, () =>
      runtime.updateNativeThread(
        { id: 'thread', metadata: { copilotJob: { replay: ['hash'] } } },
        write
      )
    )
    if (failure === 'reference') await expect(updating).rejects.toBe(rejected)
    else if (failure) await expect(updating).rejects.toThrow()
    else await updating
    const statements = query.mock.calls.map(([sql]) => sql)
    expect(statements[0]).toBe('BEGIN')
    expect(statements[1]).toContain('FOR SHARE')
    expect(statements.at(-1)).toBe(failure ? 'ROLLBACK' : 'COMMIT')
    expect(write).toHaveBeenCalledTimes(failure === 'reference' ? 0 : 1)
    if (failure !== 'reference') {
      const update = statements.findIndex((sql) => sql.startsWith('UPDATE'))
      const blob = statements.findIndex((sql) => sql.includes('mastra_skill_blobs'))
      expect(update).toBeGreaterThan(0)
      expect(blob).toBeGreaterThan(update)
    }
    expect(fixture.query).not.toHaveBeenCalled()
    expect(fixture.connect).toHaveBeenCalledOnce()
  }
)
it('requires the Studio database before constructing storage', async () => {
  vi.stubEnv('DATABASE_URL', '')
  await expect(runtime.getMastra()).rejects.toThrow('DATABASE_URL is required')
  expect(fixture.poolCreated).not.toHaveBeenCalled()
})
