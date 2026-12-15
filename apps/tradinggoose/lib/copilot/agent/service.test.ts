/** @vitest-environment node */

import { AsyncLocalStorage } from 'node:async_hooks'
import { EventEmitter } from 'node:events'
import * as webStreams from 'node:stream/web'
import * as timers from 'node:timers'
import { AGENT_CONTROL_TOPIC, AgentControlEventTypes } from '@mastra/core/agent/durable'
import { EventEmitterPubSub } from '@mastra/core/events'
import { parseModelString } from '@mastra/core/llm'
import { Mastra } from '@mastra/core/mastra'
import {
  InMemoryStore,
  type MastraCompositeStore,
  RunFenceConflictError,
} from '@mastra/core/storage'
import type { LanguageModelUsage } from '@mastra/core/stream'
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock'
import { Memory } from '@mastra/memory'
import { db } from '@tradinggoose/db'
import { realtimeStreams } from '@trigger.dev/core/v3'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  COPILOT_CONTEXT_PART,
  type CopilotRequest,
  type CopilotResponse,
  type CopilotThreadEvent,
  type HistoryResponse,
  type Pending,
  type SafeError,
  type Scope,
} from '@/lib/copilot/native/contract'
import { NativeTargetError, ObserveWorkflowExecution } from '@/lib/copilot/native/errors'
import { readNativeThreadHistory } from '@/lib/copilot/native/history'
import {
  nativeAdmissionId,
  nativeConversationIdentity,
  nativeToolCallId,
} from '@/lib/copilot/native/identity'
import { validateCopilotModel } from '@/lib/copilot/settings.server'
import { assertAcceptedServerToolReviewBase } from '@/lib/copilot/tools/server/base-tool'
import { readSseData } from '@/lib/events/stream'
import type { BackgroundExecutionTaskPayload } from '@/lib/execution/background-execution'
import { cleanupExpiredIdempotencyKeys } from '@/lib/idempotency/cleanup'
import { createNativeModel } from '@/lib/mastra/native-reasoning'
import * as runtime from '@/lib/mastra/runtime'
import { type NativeUsage, sumNativeUsage } from '@/lib/mastra/usage'
import { POST as handleStudioRequest } from '@/app/api/copilot/native/route'
import { POST as handleWorkerRequest } from '@/app/api/copilot/native/tool/route'
import { buildCopilotWorkspaceChannelId } from '@/stores/copilot/channel-id'
import * as nativeApi from '@/stores/copilot/native-api'
import { getCopilotStore, resetCopilotStoreRegistry } from '@/stores/copilot/store'
import { createDefaultDashboardLayoutProjection } from '@/widgets/layout-document'
import { createCopilotAgent } from './agent'
import { readCopilotRun } from './context'
import { assertCopilotAcceptingWork, drainCopilotWork, trackCopilotWork } from './lifecycle'
import {
  type CopilotJobState,
  claimCopilotThread,
  readCopilotJob,
  readCopilotThreadOwnership,
  saveCopilotJob,
  THREAD_LEASE_MS,
} from './ownership'
import {
  cancelCopilotRun,
  claimCopilotWorkflowAdmission,
  isCopilotRunCancelled,
  readCopilotCancellation,
} from './receipts'
import { executeCopilotCommand, finalizeCopilotJob } from './service'
import { readCopilotThreadRun } from './state'
import { type CopilotStreamEvent, copilotOutput, copilotStop, saveCopilotReplay } from './stream'
import { executeCopilotJob } from './worker'
import { createCopilotWorkerClient } from './worker-client'
import { COPILOT_CANCELLATION_POLL_INTERVAL } from './worker-contract'
import { handleCopilotWorkerOperation } from './worker-server'

const triggerContext = new AsyncLocalStorage<string>()
const triggerFrames = new Map<string, CopilotStreamEvent[]>()
const triggerCompleted = new Set<string>()
const triggerEvents = new EventEmitter()
const triggerTransport = { pipe: vi.fn(), append: vi.fn() }
realtimeStreams.setGlobalManager(triggerTransport)

vi.mock('node:timers', { spy: true })
vi.mock('@/lib/env', async (original) => ({
  ...(await original<typeof import('@/lib/env')>()),
  env: process.env,
}))

const m = vi.hoisted(() => ({
  mastra: undefined as unknown as Mastra,
  storage: undefined as unknown as MastraCompositeStore,
  pubsub: undefined as unknown as EventEmitterPubSub,
  memory: undefined as unknown as Memory,
  agent: undefined as unknown as ReturnType<typeof createCopilotAgent>,
  model: undefined as unknown as MastraLanguageModelV2Mock,
  contacts: [] as unknown[],
  session: vi.fn(),
  access: vi.fn(),
  fetch: vi.fn(),
  after: vi.fn((operation: () => Promise<void>) => operation()),
  admit: vi.fn(),
  billingContext: vi.fn(),
  accrue: vi.fn(),
  forUpdate: vi.fn(),
  threshold: vi.fn(),
  accept: vi.fn(),
  route: vi.fn(),
  business: vi.fn(),
  executionLog: vi.fn(),
  resolve: vi.fn(),
  contexts: vi.fn(),
  credential: vi.fn(),
  cancelInsert: vi.fn(),
  cancelWorkflow: vi.fn(),
  drainWorkflow: vi.fn(),
  dispatch: vi.fn(),
  triggerState: vi.fn(),
  retrieveRun: vi.fn(),
  jobs: new Map<string, Extract<BackgroundExecutionTaskPayload, { executionType: 'copilot' }>>(),
  executions: new Map<string, Promise<void>>(),
  startJobs: true,
  receipts: new Map<string, { id: string; identifier: string; value: string }>(),
  mutations: new Map<string, { key: string; namespace: string; result: unknown }>(),
}))
vi.mock('@/lib/mastra/runtime', () => ({
  getMastra: async () => m.mastra,
  getCopilotAgent: async () => m.agent,
  getAgentMemory: async () => m.memory,
  getNativeMemoryStore: async () => m.storage.getStore('memory'),
  getNativeWorkflowsStore: async () => m.storage.getStore('workflows'),
  getNativeBlobStore: async () => m.storage.getStore('blobs'),
  updateNativeThread: vi.fn(
    async (
      ...[update, writeBlobs]: Parameters<typeof import('@/lib/mastra/runtime').updateNativeThread>
    ) => {
      const memory = (await m.storage.getStore('memory'))!
      const blobs = (await m.storage.getStore('blobs'))!
      const before = structuredClone(await memory.getThreadById({ threadId: update.id }))!
      const result = await memory.updateThread(update)
      const undo: Array<() => Promise<unknown>> = []
      try {
        await writeBlobs({
          put: async (entry) => {
            const original = await blobs.get(entry.hash)
            undo.push(() => (original ? blobs.put(original) : blobs.delete(entry.hash)))
            await blobs.put(entry)
          },
          delete: async (hash) => {
            const original = await blobs.get(hash)
            if (original) undo.push(() => blobs.put(original))
            return blobs.delete(hash)
          },
        })
        return result
      } catch (error) {
        for (const restore of undo) await restore()
        await memory.updateThread({ id: update.id, metadata: before.metadata })
        throw error
      }
    }
  ),
  deleteNativeThread: vi.fn(
    async (
      threadId: string,
      _fence: unknown,
      cleanup: (transaction: {
        none: (query: string, values?: unknown[]) => Promise<null>
      }) => Promise<unknown>
    ) => {
      await m.memory.deleteThread(threadId)
      await cleanup({
        none: async (query, values) => {
          if (query.includes('mastra_skill_blobs')) {
            const blobs = (await m.storage.getStore('blobs'))!
            for (const hash of values?.[0] as string[]) await blobs.delete(hash)
          } else {
            for (const [id, row] of m.receipts)
              if (row.identifier === values?.[0]) m.receipts.delete(id)
          }
          return null
        },
      })
    }
  ),
}))
vi.mock('@/lib/mastra/native-reasoning', async (original) => ({
  ...(await original<object>()),
  createNativeModel: vi.fn((config) => Object.assign(m.model, { config })),
}))
vi.mock('@/lib/execution/background-execution', () => ({
  dispatchBackgroundExecution: (...args: unknown[]) => m.dispatch(...args),
}))
vi.mock('@/lib/workflows/queued-execution-cancellation', () => ({
  cancelPendingWorkflowExecution: m.cancelWorkflow,
  waitForPendingWorkflowExecutionDrain: m.drainWorkflow,
}))
vi.mock('@trigger.dev/sdk', async (original) => ({
  ...(await original<object>()),
  runs: { retrieve: (...args: unknown[]) => m.retrieveRun(...args) },
}))
vi.mock('@/lib/trigger/settings', () => ({
  getTriggerExecutionState: () => m.triggerState(),
}))
vi.mock('@/lib/copilot/settings.server', () => ({
  validateCopilotModel: vi.fn(),
  resolveCopilotModel: m.resolve,
}))
vi.mock('@/lib/auth', () => ({ getSession: m.session, auth: { api: { getSession: vi.fn() } } }))
vi.mock('next/server', async (original) => ({
  ...(await original<typeof import('next/server')>()),
  after: (callback: () => Promise<void>) => {
    void m.after(callback)
  },
}))
vi.mock('@/lib/copilot/process-contents', () => ({ processContextsServer: m.contexts }))
vi.mock('@/lib/permissions/utils', () => ({
  checkWorkspaceAccess: (...args: unknown[]) => m.access(...args),
  getUserEntityPermissions: vi.fn().mockResolvedValue('admin'),
}))
vi.mock('@/lib/billing/workspace-billing', async (original) => ({
  ...(await original<typeof import('@/lib/billing/workspace-billing')>()),
  resolveExecutionBillingContext: (...args: unknown[]) => m.billingContext(...args),
}))
vi.mock('@/lib/billing/usage-accrual', () => ({
  accrueUserUsageCost: (...args: unknown[]) => m.accrue(...args),
}))
vi.mock('@/lib/billing/threshold-billing', () => ({
  checkAndBillOverageThreshold: m.threshold,
}))
vi.mock('@/lib/billing/calculations/usage-monitor', () => ({
  checkServerSideUsageLimits: async () => ({ isExceeded: false }),
}))
vi.mock('@/lib/billing/model-usage', () => ({
  beginWorkflowModelUsage: async () => false,
  assertModelUsageAllowed: (...args: unknown[]) => m.admit(...args),
  recordModelUsage: (...args: unknown[]) => m.accept(...args),
}))
vi.mock('@/lib/copilot/native/business-access', () => ({
  authorizeNativeBusinessResult: (...args: unknown[]) => m.business(...args),
  authorizeNativeCredential: (...args: unknown[]) => m.credential(...args),
  readAuthorizedWorkflowExecutionLog: (...args: unknown[]) => m.executionLog(...args),
}))
vi.mock('@/lib/copilot/tools/server/workflow/check-deployment-status', () => ({
  checkDeploymentStatusServerTool: { execute: vi.fn() },
}))
vi.mock('@/lib/copilot/tools/server/router', () => ({
  routeExecution: (...args: unknown[]) => m.route(...args),
}))
vi.mock('@tradinggoose/db', () => {
  const connection = (
    lock: (key: string) => Promise<void> = async () => {},
    remember: (map: Map<string, any>, key: string) => void = () => {}
  ) => ({
    execute: () => lock('workflow-admission'),
    select: () => ({
      from: () => ({
        where: (matches: (row: unknown) => boolean) => {
          const read = () => [...m.receipts.values(), ...m.mutations.values()].filter(matches)
          return Object.assign(Promise.resolve(read()), {
            limit: (n: number) =>
              Object.assign(Promise.resolve(read().slice(0, n)), {
                for: async () => {
                  m.forUpdate()
                  for (const row of read().slice(0, n))
                    await lock('id' in row ? row.id : `${row.namespace}:${row.key}`)
                  return read().slice(0, n)
                },
              }),
          })
        },
      }),
    }),
    update: () => ({
      set: (values: { value?: string; result?: unknown }) => ({
        where: async (matches: (row: unknown) => boolean) => {
          for (const row of m.receipts.values())
            if (matches(row) && values.value !== undefined) {
              remember(m.receipts, row.id)
              m.receipts.set(row.id, { ...row, value: values.value })
            }
          for (const [key, row] of m.mutations)
            if (matches(row) && 'result' in values) {
              remember(m.mutations, key)
              m.mutations.set(key, { ...row, result: values.result })
            }
        },
      }),
    }),
    insert: () => ({
      values: (
        row:
          | { id: string; identifier: string; value: string }
          | { key: string; namespace: string; result: unknown }
      ) => ({
        onConflictDoNothing: () => {
          const returning = async () => {
            if ('key' in row) {
              const key = `${row.namespace}:${row.key}`
              await lock(key)
              if (m.mutations.has(key)) return []
              remember(m.mutations, key)
              m.mutations.set(key, row)
              return [{ key: row.key }]
            }
            await lock(row.id)
            if (row.id.startsWith('copilot:cancel:')) await m.cancelInsert()
            if (m.receipts.has(row.id)) return []
            remember(m.receipts, row.id)
            m.receipts.set(row.id, row)
            return [{ id: row.id }]
          }
          return {
            returning,
            then: (resolve: (value: unknown) => unknown, reject: (error: unknown) => unknown) =>
              returning().then(resolve, reject),
          }
        },
      }),
    }),
  })
  const locks = new Map<string, Promise<void>>()
  return {
    db: {
      ...connection(),
      transaction: async <T>(operation: (tx: ReturnType<typeof connection>) => Promise<T>) => {
        const held = new Map<string, () => void>()
        const undo = new Map<string, () => void>()
        try {
          return await operation(
            connection(
              async (key) => {
                if (held.has(key)) return
                const previous = locks.get(key)
                locks.set(
                  key,
                  new Promise<void>((resolve) => {
                    held.set(key, resolve)
                  })
                )
                await previous
              },
              (map, key) => {
                if (undo.has(key)) return
                const before = map.get(key)
                undo.set(key, () => {
                  if (before) map.set(key, before)
                  else map.delete(key)
                })
              }
            )
          )
        } catch (error) {
          for (const restore of undo.values()) restore()
          throw error
        } finally {
          for (const release of held.values()) release()
        }
      },
    },
  }
})
vi.mock('drizzle-orm', async (original) => ({
  ...(await original<object>()),
  eq: (field: { name: string }, value: unknown) => (row: Record<string, unknown>) =>
    row[field.name] === value,
  and:
    (...conditions: ((row: unknown) => boolean)[]) =>
    (row: unknown) =>
      conditions.every((condition) =>
        typeof condition === 'function' ? condition(row) : (row as any).result?.settled === false
      ),
}))

const scope: Scope = { actorUserId: 'actor', workspaceId: 'workspace' }
const renamedWorkflow = {
  success: true,
  entityKind: 'workflow',
  entityId: 'workflow',
  entityName: 'Changed',
  workspaceId: scope.workspaceId,
}
const workflowCall = {
  tool: 'run_workflow',
  args: { entityId: 'workflow', triggerBlockId: 'trigger' },
}
async function threadClaims() {
  const store = (await m.storage.getStore('workflows'))!
  const keys = new Set(vi.mocked(store.claimRunOwnership).mock.calls.map(([{ runId }]) => runId))
  return (await Promise.all([...keys].map((runId) => store.getRunOwnership({ runId })))).filter(
    (record) => record?.live
  )
}
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
function restart() {
  m.memory = new Memory({ storage: m.storage })
  m.agent = createCopilotAgent(m.memory)
  m.mastra = new Mastra({
    agents: { copilot: m.agent },
    storage: m.storage,
    pubsub: m.pubsub,
    recovery: { workflows: 'off' },
  })
}

type MockToolCall = { tool: string; args: Record<string, unknown>; toolCallId?: string }
type ResponseStep =
  | { text: string | AsyncIterable<string> }
  | { error: Error }
  | (MockToolCall & { text?: string | AsyncIterable<string> })
  | { tools: MockToolCall[] }
function setModel(...steps: Array<ResponseStep & { usage?: LanguageModelUsage }>) {
  let index = 0
  m.model = new MastraLanguageModelV2Mock({
    doStream: async (request) => {
      m.contacts.push(request)
      const step = steps[index++] ?? { text: 'Done' }
      return {
        stream: new ReadableStream({
          async start(controller) {
            if ('text' in step && step.text !== undefined) {
              controller.enqueue({ type: 'text-start', id: 'answer' })
              for await (const delta of typeof step.text === 'string' ? [step.text] : step.text)
                controller.enqueue({ type: 'text-delta', id: 'answer', delta })
              controller.enqueue({ type: 'text-end', id: 'answer' })
            }
            for (const call of 'tools' in step ? step.tools : 'tool' in step ? [step] : [])
              controller.enqueue({
                type: 'tool-call',
                toolCallId: call.toolCallId ?? 'original-tool-call',
                toolName: call.tool,
                input: JSON.stringify(call.args),
              })
            if ('error' in step) controller.enqueue({ type: 'error', error: step.error })
            controller.enqueue({
              type: 'finish',
              finishReason:
                'error' in step
                  ? 'error'
                  : 'tool' in step || 'tools' in step
                    ? 'tool-calls'
                    : 'stop',
              usage: step.usage ?? { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
            })
            controller.close()
          },
        }),
      }
    },
  })
}

function expectWorkspaceScope(request: unknown, workspaceId: string | null) {
  expect(request).toMatchObject({
    prompt: expect.arrayContaining([
      expect.objectContaining({
        role: 'system',
        content: expect.stringContaining(JSON.stringify({ workspaceId })),
      }),
    ]),
  })
}

async function* readEvents<T = CopilotThreadEvent>(stream: ReadableStream<Uint8Array>) {
  for await (const data of readSseData(stream)) yield JSON.parse(data) as T
}
function mockBrowser(threadId: string) {
  const browser = getCopilotStore(
    buildCopilotWorkspaceChannelId({
      authenticatedUserId: scope.actorUserId,
      workspaceId: scope.workspaceId!,
    })
  )
  const chat = {
    threadId,
    workspaceId: scope.workspaceId,
    title: 'Existing conversation',
    createdAt: new Date(),
    updatedAt: new Date(),
  }
  browser.setState({ selectedModel: 'configured/model', currentChat: chat })
  const post = vi
    .spyOn(nativeApi, 'postNativeCommand')
    .mockImplementation((body, signal) =>
      executeCopilotCommand(JSON.parse(body), scope.actorUserId, signal)
    )
  onTestFinished(() => {
    resetCopilotStoreRegistry()
    post.mockRestore()
  })
  return { browser, post, chat }
}
interface JobOutcome {
  status: 'success' | 'suspended' | 'failed' | 'aborted'
  threadId: string
  runId: string
  text: string
  pending: Pending[]
  error?: SafeError
  usage?: NativeUsage
}
type TestResult = CopilotResponse | HistoryResponse | JobOutcome

async function executeJob(id: string, signal?: AbortSignal) {
  const row = m.jobs.get(id)!
  try {
    const mode = (await m.triggerState()).mode
    await triggerContext.run(`trigger-${id}`, () => executeCopilotJob(row.payload, signal, mode))
  } catch (error) {
    await finalizeCopilotJob(row.payload, error instanceof Error ? error.message : String(error))
  } finally {
    m.jobs.delete(id)
  }
}
async function command(
  input: Record<string, unknown>
): Promise<{ response: Response; result: TestResult }> {
  const selected = (input.scope ?? scope) as Scope
  const { scope: _scope, ...fields } = input
  if (fields.command === 'message' || String(fields.command).startsWith('tool.'))
    fields.requestId ??= crypto.randomUUID()
  const response = await executeCopilotCommand(
    { workspaceId: selected.workspaceId, ...fields } as CopilotRequest,
    selected.actorUserId
  )
  let body: TestResult
  if (response.headers.get('content-type')?.includes('text/event-stream')) {
    const observer = readEvents(response.body!)
    try {
      const first = (await observer.next()).value
      if (first?.type !== 'thread.history') throw new Error('Expected initial native history')
      body = first.result
    } finally {
      await observer.return(undefined)
    }
  } else {
    body = (await response.json()) as CopilotResponse
    if (body.status === 'accepted' && m.startJobs) {
      const { threadId } = body
      const thread = await m.memory.getThreadById({ threadId })
      const job = thread!.metadata!.copilotJob as { id: string }
      await m.executions.get(job.id)
      const current = await m.memory.getThreadById({ threadId })
      const outcome = current!.metadata!.copilotJob as Pick<
        JobOutcome,
        'status' | 'error' | 'runId'
      >
      const { result } = await command({ scope: selected, command: 'thread.observe', threadId })
      if (result.status !== 'history') throw new Error('Expected completed native history')
      const items = result.hasMore
        ? await readNativeThreadHistory(selected, threadId)
        : result.items
      const messages = items.filter(
        (item) => item.role === 'assistant' && item.runId === outcome.runId
      )
      body = {
        ...outcome,
        threadId,
        text:
          messages
            .at(-1)
            ?.parts.flatMap((part) => (part.type === 'text' ? [part.text] : []))
            .join('') ?? '',
        pending: result.pending,
        usage: sumNativeUsage(messages),
      }
    }
  }
  return { response, result: body }
}
async function message(extra: Record<string, unknown> = {}) {
  return command({
    command: 'message',
    model: 'configured/model',
    input: { content: 'Original request🔥' },
    ...extra,
  })
}
async function admittedMessage(extra?: Record<string, unknown>) {
  const { result } = await message(extra)
  if (result.status !== 'accepted') throw new Error(JSON.stringify(result))
  return result
}
function stopRun({ threadId, runId }: { threadId: string; runId: string }) {
  return command({ command: 'cancel', threadId, runId })
}
function suspended(result: TestResult) {
  expect(result.status).toBe('suspended')
  if (result.status !== 'suspended') throw new Error(JSON.stringify(result))
  return result
}
async function pending(threadId: string) {
  const { result } = await command({
    command: 'thread.observe',
    threadId,
  })
  expect(result.status).toBe('history')
  if (result.status !== 'history') throw new Error(JSON.stringify(result))
  return result.pending
}

beforeEach(async () => {
  vi.clearAllMocks()
  m.route.mockReset()
  m.resolve.mockReset().mockImplementation(async (model: string) => {
    const { provider, modelId } = parseModelString(model)
    return { providerId: provider, modelId, apiKey: 'admin-key' }
  })
  m.contacts.length = 0
  m.receipts.clear()
  m.mutations.clear()
  m.jobs.clear()
  m.executions.clear()
  m.startJobs = true
  triggerFrames.clear()
  triggerCompleted.clear()
  triggerEvents.removeAllListeners()
  triggerTransport.pipe.mockImplementation((_key, source) => {
    const id = triggerContext.getStore()!
    const frames: CopilotStreamEvent[] = []
    triggerFrames.set(id, frames)
    const writing = (async () => {
      try {
        for await (const event of source as AsyncIterable<CopilotStreamEvent>) {
          // Trigger's writer wraps each chunk before enforcing its per-record limit.
          if (Buffer.byteLength(JSON.stringify({ data: event, id: '1234567' })) > 1_047_552)
            throw new Error('Trigger stream record exceeds 1,047,552 bytes')
          frames.push(JSON.parse(JSON.stringify(event)))
          triggerEvents.emit(id)
        }
      } finally {
        triggerCompleted.add(id)
        triggerEvents.emit(id)
      }
      return {}
    })()
    return { wait: () => writing }
  })
  vi.spyOn(copilotOutput, 'read').mockImplementation(async (id, options) => {
    async function* read() {
      let cursor = 0
      while (!options?.signal?.aborted) {
        const frames = triggerFrames.get(id) ?? []
        if (cursor < frames.length) {
          yield frames[cursor++]
          continue
        }
        if (triggerCompleted.has(id)) return
        await new Promise<void>((resolve) => {
          const wake = () => {
            triggerEvents.off(id, wake)
            options?.signal?.removeEventListener('abort', wake)
            resolve()
          }
          triggerEvents.once(id, wake)
          options?.signal?.addEventListener('abort', wake, { once: true })
        })
      }
    }
    return webStreams.ReadableStream.from(read()) as Awaited<ReturnType<typeof copilotOutput.read>>
  })
  vi.spyOn(copilotStop, 'on').mockImplementation((handler) => {
    const event = `stop:${triggerContext.getStore()}`
    triggerEvents.on(event, handler)
    return {
      off: () => {
        triggerEvents.off(event, handler)
      },
    }
  })
  vi.spyOn(copilotStop, 'send').mockImplementation(async (id, value) => {
    triggerEvents.emit(`stop:${id}`, value)
  })
  m.triggerState.mockReset().mockResolvedValue({ mode: 'local' })
  m.retrieveRun.mockReset().mockResolvedValue({ isCompleted: false })
  m.dispatch.mockReset().mockImplementation(async (job, mode) => {
    m.jobs.set(job.id, job)
    if (m.startJobs)
      m.executions.set(
        job.id,
        new Promise<void>((resolve) => setImmediate(resolve)).then(() => executeJob(job.id))
      )
    return mode === 'trigger' ? `trigger-${job.id}` : undefined
  })
  m.access.mockResolvedValue({ hasAccess: true })
  m.fetch.mockRejectedValue(new Error('Unexpected network request'))
  vi.stubEnv('INTERNAL_API_SECRET', 'copilot-service-test-signing-secret-123456')
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://studio.example.test')
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    return new URL(request.url).pathname === '/api/copilot/native/tool'
      ? handleWorkerRequest(request)
      : m.fetch(input, init)
  })
  m.billingContext.mockReset().mockResolvedValue(null)
  m.accrue.mockResolvedValue({ currentUsageBefore: 0, currentUsageAfter: 1 })
  m.admit.mockReset().mockResolvedValue(undefined)
  m.accept.mockImplementation(async (_scope, _usage, cost) => cost)
  m.business.mockResolvedValue(undefined)
  m.executionLog.mockReset()
  m.contexts.mockReset().mockResolvedValue([])
  m.credential.mockReset()
  m.cancelInsert.mockReset().mockResolvedValue(undefined)
  m.cancelWorkflow.mockReset()
  m.drainWorkflow.mockReset()
  m.storage = new InMemoryStore()
  m.pubsub = new EventEmitterPubSub()
  vi.spyOn((await m.storage.getStore('workflows'))!, 'claimRunOwnership')
  restart()
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('Copilot background execution and native history', () => {
  it(
    'drains local inference and signed accounting while refusing new work at shutdown',
    async () => {
      vi.stubGlobal('__TRADINGGOOSE_COPILOT__', undefined)
      m.startJobs = false
      const { dispatchBackgroundExecution } = await vi.importActual<
        typeof import('@/lib/execution/background-execution')
      >('@/lib/execution/background-execution')
      m.dispatch.mockImplementationOnce(dispatchBackgroundExecution)
      const provider = deferred()
      const accounting = deferred()
      const usage = { inputTokens: 12, outputTokens: 3, totalTokens: 15 }
      setModel({
        text: (async function* () {
          await provider.promise
          yield 'Looking up workflows'
        })(),
        tool: 'list_workflows',
        args: { workspaceId: 'workspace' },
        usage,
      })
      m.accept.mockImplementationOnce(async (_scope, _usage, cost) => {
        await accounting.promise
        return cost
      })
      const result = await admittedMessage({ model: 'openai/gpt-5', accessLevel: 'full' })
      await vi.waitFor(() => expect(m.contacts).toHaveLength(1))
      const worker = createCopilotWorkerClient(m.dispatch.mock.calls[0][0].payload, 'local')
      const { runId, ownerId, generation } = (await readCopilotThreadOwnership(
        scope,
        result.threadId
      ))!
      const fence = { runId, ownerId, generation }
      await worker.call('prepare', { fence })
      const target = {
        threadId: result.threadId,
        runId: result.runId,
        resourceId: nativeConversationIdentity(scope).resourceId,
        toolCallId: 'original-tool-call',
        toolName: 'list_workflows',
      }
      const finished = vi.fn()
      const drain = drainCopilotWork().then(finished)
      try {
        expect((await message()).response.status).toBe(503)
        expect((await command({ command: 'tool.approve', target })).response.status).toBe(503)
        for (const operation of ['prepare', 'usage.allow'] as const)
          await expect(worker.call(operation, { fence })).rejects.toMatchObject({ status: 503 })
        await expect(worker.call('tool', { fence, target, stage: 'studio' })).rejects.toMatchObject(
          {
            status: 503,
          }
        )
        await expect(
          worker.call('usage.record', { attemptId: 'another-run:1', usage })
        ).rejects.toMatchObject({ status: 403 })
        expect(finished).not.toHaveBeenCalled()
        provider.resolve()
        await vi.waitFor(() => expect(m.accept).toHaveBeenCalledOnce())
        expect(m.accept).toHaveBeenCalledWith(
          expect.objectContaining({ ...scope, runId: result.runId, model: 'openai/gpt-5' }),
          usage,
          expect.objectContaining({ currency: 'USD', total: expect.closeTo(0.000045, 12) }),
          expect.stringMatching(new RegExp(`^${result.runId}:[0-9a-f-]{36}:\\d+:0$`)),
          expect.objectContaining({ insert: expect.any(Function) })
        )
        expect(finished).not.toHaveBeenCalled()
      } finally {
        provider.resolve()
        accounting.resolve()
        await drain
      }
      expect(finished).toHaveBeenCalledOnce()
      expect(m.accept).toHaveBeenCalledOnce()
      expect(m.contacts).toHaveLength(1)
      expect(m.dispatch).toHaveBeenCalledOnce()
      expect(m.route).not.toHaveBeenCalled()
      expect([...m.receipts.keys()].filter((id) => id.startsWith('copilot:effect:'))).toEqual([])
      expect(await threadClaims()).toHaveLength(0)
      expect(await readCopilotJob(scope, result.threadId)).toMatchObject({
        status: 'failed',
        error: { message: expect.stringContaining('shutting down') },
      })
    },
    THREAD_LEASE_MS + 10_000
  )

  it.each(['SIGTERM', 'SIGINT'] as const)(
    'hands %s to Next after Copilot drains',
    async (signal) => {
      const { register } = await import('@/instrumentation.node')
      const copilot = deferred()
      const ordinaryRequest = deferred()
      const exit = vi.fn()
      const nextShutdown = vi.fn(async (signal: NodeJS.Signals) => {
        await ordinaryRequest.promise
        exit(signal)
      })
      const host = Object.assign(new EventEmitter(), {
        env: { ...process.env, NODE_ENV: 'production' },
        exit,
      })
      host.on('SIGTERM', nextShutdown)
      host.on('SIGINT', nextShutdown)
      vi.stubGlobal('__TRADINGGOOSE_OTEL__', { initialized: true, shutdownRegistered: false })
      vi.stubGlobal('__TRADINGGOOSE_COPILOT__', undefined)
      vi.stubGlobal('process', host)
      await register()
      trackCopilotWork(copilot.promise)
      host.emit(signal, signal)
      expect(() => assertCopilotAcceptingWork()).toThrow('Studio is shutting down')
      expect(nextShutdown).not.toHaveBeenCalled()
      copilot.resolve()
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(nextShutdown).toHaveBeenCalledExactlyOnceWith(signal)
      host.emit(signal, signal)
      expect(exit).not.toHaveBeenCalled()
      ordinaryRequest.resolve()
      await nextShutdown.mock.results[0].value
      expect(exit).toHaveBeenCalledExactlyOnceWith(signal)
    }
  )

  it('releases a command that is still acquiring thread ownership at the shutdown cutoff', async () => {
    vi.stubGlobal('__TRADINGGOOSE_COPILOT__', undefined)
    m.startJobs = false
    const acquired = deferred()
    const proceed = deferred()
    const claim = claimCopilotThread
    const spy = vi
      .spyOn(await import('./ownership'), 'claimCopilotThread')
      .mockImplementationOnce(async (...args) => {
        const owner = await claim(...args)
        acquired.resolve()
        await proceed.promise
        return owner
      })
    const requestId = crypto.randomUUID()
    try {
      const admission = message({ requestId })
      await acquired.promise
      const drain = drainCopilotWork()
      proceed.resolve()
      expect((await admission).response.status).toBe(503)
      await drain
      expect(
        await m.memory.getThreadById({ threadId: nativeAdmissionId(scope, requestId) })
      ).toBeNull()
      expect(m.receipts.size).toBe(0)
      expect(m.dispatch).not.toHaveBeenCalled()
      expect(await threadClaims()).toHaveLength(0)
    } finally {
      proceed.resolve()
      spy.mockRestore()
    }
  })

  it.each([
    { stage: 'business authorization', approval: m.business, modelCalls: 1 },
    { stage: 'billing approval', approval: m.admit, modelCalls: 0 },
  ])(
    'refuses new work when $stage finishes after the shutdown cutoff',
    async ({ approval, modelCalls }) => {
      vi.stubGlobal('__TRADINGGOOSE_COPILOT__', undefined)
      m.startJobs = false
      setModel({ tool: 'rename_workflow', args: { entityId: 'workflow', name: 'Changed' } })
      const result = await admittedMessage({ accessLevel: 'full' })
      const entered = deferred()
      const proceed = deferred()
      approval.mockImplementationOnce(() => {
        entered.resolve()
        return proceed.promise
      })
      const work = executeJob(result.runId)
      await entered.promise
      const drain = drainCopilotWork()
      proceed.resolve()
      await Promise.all([work, drain])
      expect(m.route).not.toHaveBeenCalled()
      expect([...m.receipts.keys()].filter((id) => id.startsWith('copilot:effect:'))).toEqual([])
      expect(m.contacts).toHaveLength(modelCalls)
      expect(m.accept).toHaveBeenCalledTimes(modelCalls)
    }
  )

  it('scopes admission identities to the authenticated actor', async () => {
    m.startJobs = false
    const requestId = crypto.randomUUID()
    const { result: first } = await message({ requestId })
    const { result: second } = await message({
      requestId,
      scope: { ...scope, actorUserId: 'another-actor' },
    })
    if (first.status !== 'accepted' || second.status !== 'accepted')
      throw new Error('Expected both actors to be admitted')
    expect(second.runId).not.toBe(first.runId)
    expect(second.threadId).not.toBe(first.threadId)
    expect(m.dispatch).toHaveBeenCalledTimes(2)
  })

  it.each(['local', 'trigger'])(
    'admits and recovers one %s background turn across retries, restart and later turns',
    async (mode) => {
      m.triggerState.mockResolvedValue({ mode })
      m.startJobs = false
      setModel({ text: 'Worker answer' }, { text: 'Successor answer' })
      const request: CopilotRequest = {
        command: 'message',
        requestId: crypto.randomUUID(),
        workspaceId: scope.workspaceId,
        model: 'configured/model',
        input: { content: 'Run outside the request' },
      }
      const responses = await Promise.all([
        executeCopilotCommand(request, scope.actorUserId),
        executeCopilotCommand(request, scope.actorUserId),
      ])
      expect(responses.map((response) => response.status)).toEqual([202, 202])
      const accepted = await responses[0].json()
      expect(await responses[1].json()).toEqual(accepted)
      expect(accepted.status).toBe('accepted')
      expect(m.dispatch).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ executionType: 'copilot' }),
        mode
      )
      expect(m.contacts).toEqual([])
      expect(m.admit).not.toHaveBeenCalled()
      const thread = await m.memory.getThreadById({ threadId: accepted.threadId })
      const job = thread!.metadata!.copilotJob as { id: string; runId: string }
      expect(job.runId).toBe(accepted.runId)
      expect(JSON.stringify(m.jobs.get(job.id))).not.toContain('admin-key')
      expect(await readCopilotThreadRun(scope, accepted.threadId)).toBe(accepted.runId)
      expect((await message({ threadId: accepted.threadId })).response.status).toBe(409)
      expect(
        (await command({ command: 'thread.delete', threadId: accepted.threadId })).response.status
      ).toBe(409)
      const admission = await readCopilotThreadOwnership(scope, accepted.threadId)
      if (mode === 'local') expect(admission).toMatchObject({ live: true, ownerId: accepted.runId })
      restart()
      const observation = await executeCopilotCommand(
        { command: 'thread.observe', workspaceId: scope.workspaceId, threadId: accepted.threadId },
        scope.actorUserId
      )
      const observer = readEvents(observation.body!)
      try {
        const history = (await observer.next()).value
        expect(history).toMatchObject({ type: 'thread.history', activeRunId: accepted.runId })
        expect(history).not.toHaveProperty('interruptedRunId')
        expect(history).not.toHaveProperty('error')
      } finally {
        await observer.return(undefined)
      }
      await executeJob(job.id)
      expect(
        (await readCopilotThreadOwnership(scope, accepted.threadId))!.generation
      ).toBeGreaterThan(admission!.generation)
      expect(m.contacts).toHaveLength(1)
      const saved = await (await m.storage.getStore('memory'))!.listMessages({
        threadId: accepted.threadId,
        perPage: false,
      })
      expect(saved.messages.filter(({ role }) => role === 'user')).toHaveLength(1)
      const { prompt } = m.contacts[0] as { prompt: { role: string }[] }
      expect(prompt.filter(({ role }) => role === 'user')).toHaveLength(1)
      expect(m.accept).toHaveBeenCalledOnce()
      expect(await readCopilotThreadRun(scope, accepted.threadId)).toBeUndefined()
      expect(await (await executeCopilotCommand(request, scope.actorUserId)).json()).toEqual(
        accepted
      )
      m.startJobs = true
      expect((await message({ threadId: accepted.threadId })).result.status).toBe('success')
      expect(await (await executeCopilotCommand(request, scope.actorUserId)).json()).toEqual(
        accepted
      )
      expect(m.dispatch).toHaveBeenCalledTimes(2)
      expect(m.contacts).toHaveLength(2)
      expect(m.accept).toHaveBeenCalledTimes(2)
      expect(
        (
          await executeCopilotCommand(
            { ...request, input: { content: 'Changed' } },
            scope.actorUserId
          )
        ).status
      ).toBe(409)
    }
  )

  it('admits remote dispatch without Redis', async () => {
    m.triggerState.mockResolvedValue({ mode: 'trigger' })
    vi.stubEnv('REDIS_URL', '')
    m.startJobs = false
    const { response, result } = await message()
    expect(response.status).toBe(202)
    expect(result.status).toBe('accepted')
    expect(m.dispatch).toHaveBeenCalledOnce()
    expect(m.contacts).toEqual([])
  })

  it.each(['early failure', 'late failure', 'early success'] as const)(
    'honors the admission result after Trigger dispatch (%s)',
    async (timing) => {
      m.triggerState.mockResolvedValue({ mode: 'trigger' })
      const success = timing === 'early success'
      const failure = 'Trigger acknowledgment was lost'
      m.dispatch.mockImplementationOnce(async (job) => {
        m.jobs.set(job.id, job)
        if (timing !== 'late failure') {
          const waiting = vi.spyOn(await import('./ownership'), 'waitForCopilotRunRelease')
          try {
            m.executions.set(job.id, executeJob(job.id))
            await vi.waitFor(() =>
              expect(waiting).toHaveBeenCalledWith(
                scope,
                job.payload.threadId,
                job.payload.runId,
                expect.any(AbortSignal)
              )
            )
          } finally {
            waiting.mockRestore()
          }
        }
        if (!success) throw new Error(failure)
        return `trigger-${job.id}`
      })

      setModel({ text: 'Worker answer' })
      const { response, result } = await message()
      expect(response.status).toBe(success ? 202 : 503)
      expect(m.dispatch).toHaveBeenCalledOnce()
      const [
        {
          id,
          payload: { threadId, runId },
        },
      ] = m.dispatch.mock.calls[0]
      const outcome = success
        ? { status: 'success' }
        : { status: 'failed', error: { code: 'GENERATION_FAILED', message: failure } }
      expect(result).toMatchObject(outcome)
      if (timing === 'late failure') await executeJob(id)
      else await m.executions.get(id)

      const count = success ? 1 : 0
      expect.soft(m.resolve).toHaveBeenCalledTimes(count)
      expect.soft(createNativeModel).toHaveBeenCalledTimes(count)
      expect.soft(m.contacts).toHaveLength(count)
      expect.soft(m.admit).toHaveBeenCalledTimes(count)
      expect.soft(m.accept).toHaveBeenCalledTimes(count)
      expect(m.route).not.toHaveBeenCalled()
      const thread = await m.memory.getThreadById({ threadId })
      expect(thread?.metadata?.copilotJob).toMatchObject({ id, runId, ...outcome })
      expect(await threadClaims()).toHaveLength(0)
    }
  )

  it.each([false, true])(
    'cancels an admitted turn before its worker starts (other instance: %s)',
    async (otherInstance) => {
      m.startJobs = false
      setModel({ text: 'Next turn' })
      const accepted = await admittedMessage()
      const [job] = m.jobs.values()
      if (otherInstance) restart()
      expect(
        (await command({ command: 'cancel', threadId: accepted.threadId, runId: accepted.runId }))
          .result
      ).toMatchObject({ status: 'cancel_requested' })
      expect(await readCopilotThreadRun(scope, accepted.threadId)).toBeUndefined()
      await executeJob(job.id)
      expect(m.contacts).toEqual([])
      expect(m.accept).not.toHaveBeenCalled()
      m.startJobs = true
      expect((await message({ threadId: accepted.threadId })).result).toMatchObject({
        status: 'success',
        text: 'Next turn',
      })
    }
  )

  it('does not let a delayed local worker take over a successor generation', async () => {
    m.startJobs = false
    setModel({ text: 'Must not run' })
    const accepted = await admittedMessage()
    const [job] = m.jobs.values()
    const admission = (await readCopilotThreadOwnership(scope, accepted.threadId))!
    expect(admission.live).toBe(true)
    restart()
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
    let successor: Awaited<ReturnType<typeof claimCopilotThread>> | undefined
    try {
      vi.setSystemTime(admission.leaseExpiresAt!.getTime() + 1)
      successor = await claimCopilotThread(scope, accepted.threadId, 'successor-run')
      const before = await readCopilotThreadOwnership(scope, accepted.threadId)
      await expect(executeCopilotJob(job.payload, undefined, 'local')).rejects.toMatchObject({
        status: 409,
      })
      expect(await readCopilotThreadOwnership(scope, accepted.threadId)).toEqual(before)
      expect(m.contacts).toEqual([])
      expect(m.accept).not.toHaveBeenCalled()
    } finally {
      await successor?.release()
      vi.useRealTimers()
    }
  })

  it.each(['message', 'thread.delete'] as const)(
    'clears a crashed unfinished job before %s without requiring an observer',
    async (operation) => {
      setModel(
        { tool: 'rename_workflow', args: { entityId: 'workflow', name: 'Changed' } },
        { text: 'New response' }
      )
      const initial = suspended((await message({ accessLevel: 'limited' })).result)
      const store = (await m.storage.getStore('memory'))!
      const thread = (await store.getThreadById({ threadId: initial.threadId }))!
      await store.updateThread({
        id: initial.threadId,
        metadata: {
          ...thread.metadata,
          copilotJob: {
            ...(thread.metadata!.copilotJob as Record<string, unknown>),
            status: undefined,
          },
        },
      })
      restart()
      const result =
        operation === 'message'
          ? (await message({ threadId: initial.threadId })).result
          : (await command({ command: operation, threadId: initial.threadId })).result
      expect(result).toMatchObject({ status: operation === 'message' ? 'success' : 'updated' })
      expect(
        await (await m.storage.getStore('workflows'))!.getWorkflowRunById({ runId: initial.runId })
      ).toBeNull()
      expect(m.route).not.toHaveBeenCalled()
    }
  )

  it('recovers the failed worker charge after restart without another model request', async () => {
    m.billingContext.mockResolvedValue({
      billingUserId: 'payer',
      tier: { copilotCostMultiplier: '3' },
    })
    const real = await vi.importActual<typeof import('@/lib/billing/model-usage')>(
      '@/lib/billing/model-usage'
    )
    m.accept.mockImplementation(real.recordModelUsage)
    m.accrue.mockRejectedValueOnce(new Error('Ledger failed'))
    setModel({ text: 'Measured' })
    expect((await message({ model: 'openai/gpt-5' })).result.status).toBe('failed')
    expect(m.accrue).toHaveBeenCalledOnce()
    restart()
    m.receipts.clear()
    await cleanupExpiredIdempotencyKeys({ namespace: 'copilot-usage' })
    await cleanupExpiredIdempotencyKeys({ namespace: 'copilot-usage' })
    expect(m.contacts).toHaveLength(1)
    expect(m.accept.mock.calls[1][3]).toEqual(m.accept.mock.calls[0][3])
    expect(m.accrue).toHaveBeenCalledTimes(2)
    expect(m.accrue.mock.calls[1][0]).toEqual(m.accrue.mock.calls[0][0])
    expect(m.threshold).toHaveBeenCalledOnce()
  })

  it.each([true, false])(
    'retains admitted billing (enabled=%s) across transfer, cancellation and record retry',
    async (enabled) => {
      const context = {
        workspaceId: scope.workspaceId,
        actorUserId: scope.actorUserId,
        billingUserId: 'original-owner',
        billingOwner: { type: 'user', userId: 'original-owner' },
        subscription: null,
        tier: { copilotCostMultiplier: '3' },
        scopeId: 'original-owner',
        scopeType: 'user',
        rates: { workflowExecutionChargeUsd: 0.25, functionExecutionChargeUsd: 0.01 },
      }
      m.billingContext.mockResolvedValue(enabled ? context : null)
      const real = await vi.importActual<typeof import('@/lib/billing/model-usage')>(
        '@/lib/billing/model-usage'
      )
      m.admit.mockImplementation(real.assertModelUsageAllowed)
      m.accept.mockImplementation(real.recordModelUsage)
      setModel({
        text: (async function* () {
          // Transfer after usage.allow, before the independent usage.record request.
          m.billingContext.mockResolvedValue({
            ...context,
            billingUserId: 'new-owner',
            scopeId: 'new-owner',
          })
          yield 'Completed answer'
        })(),
      })
      const model = 'openai/gpt-5'
      const initial = (await message({ model })).result
      if (initial.status !== 'success') throw new Error(JSON.stringify(initial))
      const thread = (await m.memory.getThreadById({ threadId: initial.threadId }))!
      const job = thread.metadata!.copilotJob as { id: string }
      const identity = {
        ...scope,
        threadId: initial.threadId,
        runId: initial.runId,
        jobId: job.id,
        model,
      }
      await cancelCopilotRun({ scope, threadId: initial.threadId, runId: initial.runId })
      await (await m.storage.getStore('memory'))!.updateThread({
        id: initial.threadId,
        metadata: {
          ...thread.metadata,
          copilotJob: { id: 'successor', runId: 'successor', status: 'success' },
        },
      })
      const fence = { runId: 'expired-owner', ownerId: initial.runId, generation: 1 }
      const count = m.accept.mock.calls.length
      await handleCopilotWorkerOperation(identity, 'usage.record', {
        attemptId: `${initial.runId}:delayed-attempt:0:0`,
        usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 },
      })
      expect(m.accept).toHaveBeenCalledTimes(count + 1)
      expect(m.accept).toHaveBeenLastCalledWith(
        expect.objectContaining({
          runId: initial.runId,
          actorUserId: scope.actorUserId,
          workspaceId: scope.workspaceId,
        }),
        { inputTokens: 12, outputTokens: 3, totalTokens: 15 },
        expect.any(Object),
        `${initial.runId}:delayed-attempt:0:0`,
        expect.objectContaining({ insert: expect.any(Function), select: expect.any(Function) })
      )
      await expect(
        handleCopilotWorkerOperation(identity, 'usage.allow', { fence })
      ).rejects.toMatchObject({ status: 409 })
      if (enabled) {
        m.accrue.mockRejectedValueOnce(new Error('Ledger commit failed'))
        const recording = () =>
          handleCopilotWorkerOperation(identity, 'usage.record', {
            attemptId: `${initial.runId}:retry:0:0`,
            usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 },
          })
        await expect(recording()).rejects.toThrow('Ledger commit failed')
        const before = m.accrue.mock.calls.length
        const pause = deferred()
        m.forUpdate.mockClear()
        m.accrue.mockImplementationOnce(async () => {
          await pause.promise
          return { currentUsageBefore: 0, currentUsageAfter: 1 }
        })
        const retries = Promise.all([recording(), recording()])
        try {
          await vi.waitFor(() => expect(m.forUpdate).toHaveBeenCalledTimes(2))
        } finally {
          pause.resolve()
        }
        const [first, second] = await retries
        expect(first).toMatchObject({ currency: 'USD' })
        expect(m.mutations.get(`copilot-usage:${initial.runId}:retry:0:0`)?.result).toMatchObject({
          cost: first,
          settled: true,
        })
        expect(second).toEqual(first)
        expect(m.accrue).toHaveBeenCalledTimes(before + 1)
        for (const [charge] of m.accrue.mock.calls)
          expect(charge.billingContext).toMatchObject(context)
      } else expect(m.accrue).not.toHaveBeenCalled()
      expect(m.billingContext).toHaveBeenCalledOnce()
      for (const [admitted] of m.admit.mock.calls)
        expect(admitted.billingContext).toEqual(enabled ? context : null)
    }
  )

  it.each(['new', 'edit'])(
    'retains the accepted %s input when worker credentials disappear before native streaming',
    async (kind) => {
      const contexts = [{ kind: 'docs' as const, label: 'Docs' }]
      let editing: { threadId: string; messageId: string } | undefined
      if (kind === 'edit') {
        setModel({ text: 'Previous answer' })
        const initial = (await message({ input: { content: 'Previous prompt', contexts } })).result
        if (initial.status !== 'success') throw new Error(JSON.stringify(initial))
        const stored = await (await m.storage.getStore('memory'))!.listMessages({
          threadId: initial.threadId,
          perPage: false,
        })
        editing = { threadId: initial.threadId, messageId: stored.messages[0].id }
        m.contacts.length = 0
      }
      m.startJobs = false
      setModel({ text: 'Must not run' })
      const text = 'Use the current managed credential'
      const image = {
        type: 'image' as const,
        image: 'data:image/png;base64,aGVsbG8=',
        mediaType: 'image/png',
      }
      const { result: accepted } = await message({
        ...editing,
        input: { content: kind === 'edit' ? text : [{ type: 'text', text }, image], contexts },
      })
      if (accepted.status !== 'accepted') throw new Error(JSON.stringify(accepted))
      const [job] = m.jobs.values()
      const queued = job.payload
      expect(queued).toMatchObject({ messageId: accepted.messageId })
      expect(queued.request).not.toHaveProperty('input')
      expect(JSON.stringify(queued)).not.toContain(image.image)
      const expectedInput = {
        id: accepted.messageId,
        role: 'user',
        parts: [
          { type: 'text', text },
          ...(kind === 'edit'
            ? []
            : [{ type: 'file', data: image.image, mimeType: image.mediaType }]),
          { type: COPILOT_CONTEXT_PART, data: contexts },
        ],
      }
      expect(
        (await command({ command: 'thread.observe', threadId: accepted.threadId })).result
      ).toMatchObject({ items: [expectedInput] })
      m.resolve.mockRejectedValue(new NativeTargetError('Managed credential was removed', 409))
      await executeJob(job.id)
      const current = await m.memory.getThreadById({ threadId: accepted.threadId })
      expect(current!.metadata!.copilotJob).toMatchObject({
        status: 'failed',
        error: { code: 'STALE_TARGET', message: 'Managed credential was removed' },
      })
      expect(m.contacts).toEqual([])
      expect(await readCopilotThreadRun(scope, accepted.threadId)).toBeUndefined()
      restart()
      const observation = await executeCopilotCommand(
        { command: 'thread.observe', workspaceId: scope.workspaceId, threadId: accepted.threadId },
        scope.actorUserId
      )
      const events = readEvents(observation.body!)
      try {
        expect((await events.next()).value).toMatchObject({
          type: 'thread.history',
          activeRunId: null,
          error: { message: 'Managed credential was removed' },
          result: { items: [expectedInput] },
        })
      } finally {
        await events.return(undefined)
      }
    }
  )

  it.each([
    { mode: 'local', interruption: 'Stop' },
    { mode: 'local', interruption: 'ownership loss' },
    { mode: 'trigger', interruption: 'Stop' },
  ])(
    'renews a live $mode preflight beyond lease expiry and prevents inference after $interruption',
    async ({ mode, interruption }) => {
      m.triggerState.mockResolvedValue({ mode })
      const threadId = crypto.randomUUID()
      await m.memory.createThread({ threadId, ...nativeConversationIdentity(scope) })
      const workflows = (await m.storage.getStore('workflows'))!
      vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
      setModel({ text: 'Must not run' })
      const preparing = deferred()
      const release = deferred()
      let generationSignal!: AbortSignal
      m.contexts.mockImplementationOnce(async (...args) => {
        generationSignal = args.at(-1).signal
        preparing.resolve()
        await release.promise
        if (generationSignal.aborted) throw new DOMException('Aborted', 'AbortError')
        return []
      })
      const request = new AbortController()
      const response = await executeCopilotCommand(
        {
          command: 'message',
          requestId: crypto.randomUUID(),
          workspaceId: scope.workspaceId,
          threadId,
          model: 'configured/model',
          input: {
            content: 'Stop before acceptance',
            contexts: [{ kind: 'docs', label: 'Docs' }],
          },
        },
        scope.actorUserId,
        request.signal
      )
      const accepted = await response.json()
      await preparing.promise
      const owner = (await readCopilotThreadOwnership(scope, threadId))!
      await vi.advanceTimersByTimeAsync(16_000)
      expect(await readCopilotThreadOwnership(scope, threadId)).toMatchObject({
        ownerId: owner.ownerId,
        live: true,
      })
      const observation = await executeCopilotCommand(
        { command: 'thread.observe', workspaceId: scope.workspaceId, threadId },
        scope.actorUserId
      )
      const observer = readEvents<CopilotThreadEvent>(observation.body!)
      let successor: Awaited<ReturnType<typeof workflows.getRunOwnership>> = null
      let stopping: ReturnType<typeof command> | undefined
      let acknowledged = false
      const abort = vi.spyOn(m.pubsub, 'publish')
      try {
        const event = (await observer.next()).value
        expect(event).toMatchObject({ type: 'thread.history', activeRunId: owner.ownerId })
        expect(event).not.toHaveProperty('interruptedRunId')
        expect(m.contacts).toHaveLength(0)
        if (interruption === 'Stop') {
          stopping = command({ command: 'cancel', threadId, runId: accepted.runId }).then(
            (result) => {
              acknowledged = true
              return result
            }
          )
          await vi.waitFor(async () =>
            expect(await isCopilotRunCancelled(accepted.runId)).toBe(true)
          )
          if (mode === 'trigger')
            expect(copilotStop.send).toHaveBeenCalledWith(`trigger-${accepted.runId}`, {
              runId: accepted.runId,
            })
          else
            expect(abort).toHaveBeenCalledWith(AGENT_CONTROL_TOPIC(accepted.runId), {
              type: AgentControlEventTypes.ABORT_REQUEST,
              runId: accepted.runId,
              data: {},
            })
          await vi.advanceTimersByTimeAsync(COPILOT_CANCELLATION_POLL_INTERVAL)
          expect(generationSignal.aborted).toBe(true)
          expect(acknowledged).toBe(false)
          expect(await readCopilotThreadOwnership(scope, threadId)).toMatchObject({
            ownerId: owner.ownerId,
            live: true,
          })
          await expect(claimCopilotThread(scope, threadId, 'competing-run')).rejects.toMatchObject({
            status: 409,
          })
        } else {
          const takeover = await workflows.claimRunOwnership({
            runId: owner.runId,
            ownerId: 'successor',
            leaseMs: 15_000,
            force: true,
          })
          expect(takeover.acquired).toBe(true)
          successor = takeover.record
          await vi.advanceTimersByTimeAsync(5_000)
          await vi.waitFor(() => expect(generationSignal.aborted).toBe(true))
        }
        release.resolve()
        if (successor) {
          await Promise.all(m.executions.values())
          expect(await readCopilotThreadOwnership(scope, threadId)).toEqual(successor)
        } else {
          await vi.waitFor(async () =>
            expect((await readCopilotThreadOwnership(scope, threadId))?.live).toBe(false)
          )
        }
        if (stopping) expect((await stopping).result).toMatchObject({ status: 'cancel_requested' })
        expect(m.contacts).toHaveLength(0)
        expect(m.accept).not.toHaveBeenCalled()
        if (interruption === 'Stop') {
          expect((await m.memory.getThreadById({ threadId }))?.metadata?.copilotJob).toMatchObject({
            status: 'aborted',
          })
          expect(await pending(threadId)).toEqual([])
          setModel({ text: 'Continued after Stop' })
          expect((await message({ threadId })).result).toMatchObject({
            status: 'success',
            text: 'Continued after Stop',
          })
        }
      } finally {
        release.resolve()
        await observer.return(undefined)
        if (successor) await workflows.releaseRunOwnership(successor)
        abort.mockRestore()
        vi.useRealTimers()
      }
    }
  )

  it('bounds an unresponsive native lease renewal', async () => {
    vi.useFakeTimers()
    const workflows = (await m.storage.getStore('workflows'))!
    const ownership = await claimCopilotThread(scope, 'stalled-thread', 'stalled-run')
    const stalled = vi
      .spyOn(workflows, 'renewRunOwnership')
      .mockImplementationOnce(() => new Promise<never>(() => {}))
    try {
      const rejected = expect(ownership.renew()).rejects.toMatchObject({ status: 409 })
      await vi.advanceTimersByTimeAsync(15_001)
      await rejected
      expect(ownership.signal.aborted).toBe(true)
    } finally {
      stalled.mockRestore()
      await ownership.release()
      vi.useRealTimers()
    }
    expect((await readCopilotThreadOwnership(scope, 'stalled-thread'))?.leaseExpiresAt).toBeNull()
  })

  it.each(['initial', 'periodic'] as const)(
    'bounds a stalled Studio tool lease renewal during %s',
    async (phase) => {
      vi.useFakeTimers()
      const threadId = crypto.randomUUID()
      const runId = crypto.randomUUID()
      await m.memory.createThread({
        threadId,
        ...nativeConversationIdentity(scope),
        metadata: { copilotJob: { id: runId, runId } },
      })
      const ownership = await claimCopilotThread(scope, threadId, runId, runId)
      await ownership.handoff()
      const target = {
        threadId,
        runId,
        ...nativeConversationIdentity(scope),
        toolName: 'rename_workflow',
        toolCallId: 'held-tool',
      }
      const args = { entityId: 'workflow', name: 'Changed' }
      const storedRun = vi.spyOn(await import('./context'), 'readCopilotRun').mockResolvedValue({
        scope,
        threadId,
        runId,
        model: 'configured/model',
        accessLevel: 'full',
      })
      const savedCall = vi
        .spyOn(await import('@/lib/copilot/native/target'), 'resolveNativePendingTarget')
        .mockResolvedValue({ target, originalArgs: args, stage: 'result' })
      const workflows = (await m.storage.getStore('workflows'))!
      const contenderEntered = deferred()
      const letContenderClaim = deferred()
      let contender: Promise<unknown> | undefined
      let markedGeneration: number | undefined
      if (phase === 'periodic') {
        vi.mocked(workflows.claimRunOwnership).mockRestore()
        const nativeClaim = workflows.claimRunOwnership.bind(workflows)
        vi.spyOn(workflows, 'claimRunOwnership').mockImplementation(async (claim) => {
          if (claim.ownerId === 'competing-run') {
            contenderEntered.resolve()
            await letContenderClaim.promise
          }
          return nativeClaim(claim)
        })
        contender = claimCopilotThread(scope, threadId, 'competing-run').catch((error) => error)
        await contenderEntered.promise
      }
      const renew = workflows.renewRunOwnership.bind(workflows)
      const renewal = deferred()
      const receipt = deferred()
      const entered = deferred()
      let initialRenewed = false
      const stalled = vi.spyOn(workflows, 'renewRunOwnership').mockImplementation(async (args) => {
        if (phase === 'periodic' && !initialRenewed) initialRenewed = true
        else await renewal.promise
        return renew(args)
      })
      let receiptCheck: { mockRestore(): void } | undefined
      let toolSignal: AbortSignal | undefined
      let mutated = false
      m.route.mockImplementationOnce(async (_name, _args, context) => {
        toolSignal = context.signal
        entered.resolve()
        await new Promise((resolve) => setTimeout(resolve, THREAD_LEASE_MS + 1000))
        toolSignal!.throwIfAborted()
        mutated = true
        return renamedWorkflow
      })
      let settled = false
      let failure: unknown
      const execution = handleCopilotWorkerOperation(
        { ...scope, threadId, runId, jobId: runId, model: 'configured/model' },
        'tool',
        {
          target,
          stage: 'studio',
          fence: ownership.fence,
        }
      )
        .catch((error) => {
          failure = error
        })
        .finally(() => {
          settled = true
        })
      try {
        if (phase === 'periodic') {
          await entered.promise
          markedGeneration = (await readCopilotJob(scope, threadId))!.studioGeneration!
          receiptCheck = vi
            .spyOn(await import('./receipts'), 'assertCopilotRunActive')
            .mockReturnValue(receipt.promise)
        }
        await vi.advanceTimersByTimeAsync(THREAD_LEASE_MS - 1)
        expect(settled).toBe(false)
        await vi.advanceTimersByTimeAsync(2)
        if (phase === 'periodic') {
          expect(toolSignal?.aborted).toBe(true)
          letContenderClaim.resolve()
          expect(await contender).toMatchObject({ status: 409 })
          expect((await readCopilotThreadOwnership(scope, threadId))!.generation).toBeGreaterThan(
            markedGeneration!
          )
          expect((await readCopilotJob(scope, threadId))!.studioGeneration).toBe(markedGeneration)
          await expect(
            claimCopilotThread(scope, threadId, runId, 'different-job', undefined, markedGeneration)
          ).rejects.toMatchObject({ status: 409 })
        } else expect(settled).toBe(true)
        expect(mutated).toBe(false)
        await vi.advanceTimersByTimeAsync(1000)
        expect(mutated).toBe(false)
        expect(settled).toBe(true)
        expect(failure).toMatchObject({ status: 409 })
        if (phase === 'periodic') {
          expect((await readCopilotJob(scope, threadId))!.studioGeneration).toBeNull()
          await expect(
            claimCopilotThread(scope, threadId, runId, runId, undefined, markedGeneration)
          ).rejects.toMatchObject({ status: 409 })
        }
        renewal.resolve()
        receipt.resolve()
        await vi.advanceTimersByTimeAsync(THREAD_LEASE_MS + 1000)
        expect(m.route).toHaveBeenCalledTimes(phase === 'initial' ? 0 : 1)
        expect(mutated).toBe(false)
      } finally {
        letContenderClaim.resolve()
        await contender
        renewal.resolve()
        receipt.resolve()
        await vi.advanceTimersByTimeAsync(THREAD_LEASE_MS + 1000)
        await execution
        storedRun.mockRestore()
        savedCall.mockRestore()
        receiptCheck?.mockRestore()
        stalled.mockRestore()
        await ownership.release()
        vi.useRealTimers()
      }
    }
  )

  it.each(
    ['local', 'trigger'].flatMap((mode) =>
      ['startup', 'provider'].map((phase) => ({ mode, phase }))
    )
  )(
    'redacts a native $phase failure in $mode mode and releases the conversation for another message',
    async ({ mode, phase }) => {
      m.triggerState.mockResolvedValue({ mode })
      const threadId = crypto.randomUUID()
      await m.memory.createThread({ threadId, ...nativeConversationIdentity(scope) })
      const error = Object.assign(new Error('Native failure: admin-key'), {
        statusCode: 401,
        isRetryable: false,
      })
      setModel(...(phase === 'provider' ? [{ error }] : []), { text: 'Retry succeeded' })
      if (phase === 'startup') vi.spyOn(m.agent, 'getDefaultOptions').mockRejectedValueOnce(error)
      expect((await message({ threadId })).result).toMatchObject({
        status: 'failed',
        error: { code: 'GENERATION_FAILED', message: 'Native failure: [redacted]' },
      })
      expect(m.contacts).toHaveLength(phase === 'provider' ? 1 : 0)
      expect(await readCopilotThreadRun(scope, threadId)).toBeUndefined()
      expect((await message({ threadId })).result).toMatchObject({
        status: 'success',
        threadId,
        text: 'Retry succeeded',
      })
      expect(m.contacts).toHaveLength(phase === 'provider' ? 2 : 1)
      if (phase === 'startup') expect(m.accept).toHaveBeenCalledOnce()
    }
  )

  it('delivers buffered local output after Mastra clears its active run', async () => {
    m.startJobs = false
    setModel({ text: 'Buffered answer' })
    const accepted = await admittedMessage()
    const release = deferred()
    const subscribe = m.agent.subscribeToThread.bind(m.agent)
    vi.spyOn(m.agent, 'subscribeToThread').mockImplementation(async (options) => {
      const subscription = await subscribe<unknown>(options)
      return {
        ...subscription,
        stream: (async function* () {
          for await (const part of subscription.stream) {
            if (part.type !== 'thread-history') {
              await release.promise
              expect(subscription.activeRunId()).toBeNull()
            }
            yield part
          }
        })(),
      }
    })
    const response = await executeCopilotCommand(
      { command: 'thread.observe', workspaceId: scope.workspaceId, threadId: accepted.threadId },
      scope.actorUserId
    )
    const events = readEvents(response.body!)
    try {
      expect((await events.next()).value?.type).toBe('thread.history')
      await executeJob(accepted.runId)
      release.resolve()
      const output: CopilotThreadEvent[] = []
      for await (const event of events) {
        output.push(event)
        if (event.type === 'thread.status') break
      }
      expect(output).toContainEqual(expect.objectContaining({ type: 'thread.started' }))
      expect(output.filter((event) => event.type === 'thread.output')).toEqual([
        {
          type: 'thread.output',
          runId: accepted.runId,
          event: { type: 'text.delta', text: 'Buffered answer' },
        },
      ])
      expect(output.at(-1)).toMatchObject({ type: 'thread.status', status: 'success' })
    } finally {
      release.resolve()
      await events.return(undefined)
    }
  })

  it('drains native work after the public Trigger core pipe rejects transport', async () => {
    m.triggerState.mockResolvedValue({ mode: 'trigger' })
    m.startJobs = false
    const writing = deferred()
    const drain = deferred()
    const failure = new Error('Trigger transport failed')
    setModel({ text: 'Drained native output' })
    const accepted = await admittedMessage()
    const memory = (await m.storage.getStore('memory'))!
    const save = memory.saveMessages.bind(memory)
    vi.spyOn(memory, 'saveMessages').mockImplementation(async (args) => {
      if (args.messages.some((message) => message.role === 'assistant')) {
        writing.resolve()
        await drain.promise
      }
      return save(args)
    })
    triggerTransport.pipe.mockImplementation((_key, source) => {
      const sending = (async () => {
        const iterator = (source as AsyncIterable<CopilotStreamEvent>)[Symbol.asyncIterator]()
        for (;;) {
          const next = await iterator.next()
          if (next.done) return {}
          if (next.value.type === 'thread.started') {
            await writing.promise
            throw failure
          }
        }
      })()
      return { stream: new ReadableStream(), wait: () => sending }
    })
    const caught = vi.fn()
    const execution = executeCopilotJob(m.jobs.get(accepted.runId)!.payload).catch(caught)
    try {
      await writing.promise
      await vi.waitFor(() => expect((m.contacts[0] as any).abortSignal.aborted).toBe(true))
      expect(caught).not.toHaveBeenCalled()
      expect(await readCopilotThreadRun(scope, accepted.threadId)).toBe(accepted.runId)
      drain.resolve()
      await execution
      expect(caught).toHaveBeenCalledExactlyOnceWith(failure)
      expect(await readCopilotThreadRun(scope, accepted.threadId)).toBeUndefined()
      expect(await threadClaims()).toHaveLength(0)
    } finally {
      drain.resolve()
      await execution
    }
  })

  it.each(['empty', 'completed'])(
    'rechecks idle %s history when another tab admits a local turn during ownership reads',
    async (initial) => {
      const threadId = crypto.randomUUID()
      await m.memory.createThread({ threadId, ...nativeConversationIdentity(scope) })
      setModel({ text: 'Earlier answer' })
      if (initial === 'completed') await message({ threadId })
      m.startJobs = false
      setModel({ text: 'Answer from the newly admitted turn' })
      const captured = deferred()
      const release = deferred()
      const readOwnership = readCopilotThreadOwnership
      const owner = vi
        .spyOn(await import('./ownership'), 'readCopilotThreadOwnership')
        .mockImplementationOnce(async (...args) => {
          const idle = await readOwnership(...args)
          captured.resolve()
          await release.promise
          return idle
        })
      onTestFinished(() => owner.mockRestore())
      const { browser, chat } = mockBrowser(threadId)
      const selecting = browser.getState().selectChat(chat)
      try {
        await captured.promise
        const accepted = await admittedMessage({ threadId })
        release.resolve()
        await selecting
        expect(browser.getState()).toMatchObject({
          currentRunId: accepted.runId,
          isSendingMessage: true,
          error: null,
          historyError: null,
        })
        await executeJob(accepted.runId)
        await vi.waitFor(() =>
          expect(browser.getState()).toMatchObject({
            isSendingMessage: false,
            error: null,
            messages: expect.arrayContaining([
              expect.objectContaining({ content: 'Answer from the newly admitted turn' }),
            ]),
          })
        )
      } finally {
        release.resolve()
        await selecting
      }
    }
  )

  it.each([
    { mode: 'local', pause: 'source history' },
    { mode: 'trigger', pause: 'source history' },
    { mode: 'local', pause: 'ownership' },
    { mode: 'trigger', pause: 'liveness' },
  ] as const)(
    'delivers $mode history delayed at $pause without interrupting the completed browser answer',
    async ({ mode, pause }) => {
      m.triggerState.mockResolvedValue({ mode })
      m.startJobs = false
      setModel({ text: 'Completed while history was delayed' })
      const accepted = await admittedMessage()
      const captured = deferred()
      const release = deferred()
      if (pause === 'ownership') {
        const readOwnership = readCopilotThreadOwnership
        const read = vi
          .spyOn(await import('./ownership'), 'readCopilotThreadOwnership')
          .mockImplementationOnce(async (...args) => {
            captured.resolve()
            await release.promise
            return readOwnership(...args)
          })
        onTestFinished(() => read.mockRestore())
      } else if (pause === 'liveness') {
        m.retrieveRun.mockImplementationOnce(async () => {
          captured.resolve()
          await release.promise
          return { isCompleted: true }
        })
      } else if (mode === 'local') {
        const subscribe = m.agent.subscribeToThread.bind(m.agent)
        vi.spyOn(m.agent, 'subscribeToThread').mockImplementation(async (options) => {
          const subscription = await subscribe<unknown>(options)
          return {
            ...subscription,
            stream: (async function* () {
              for await (const part of subscription.stream) {
                if (part.type === 'thread-history') {
                  captured.resolve()
                  await release.promise
                }
                yield part
              }
            })(),
          }
        })
      } else {
        const read = vi.mocked(copilotOutput.read).getMockImplementation()!
        vi.mocked(copilotOutput.read).mockImplementation(async (...args) => {
          const stream = await read(...args)
          captured.resolve()
          await release.promise
          return stream
        })
      }
      const cancellation = new AbortController()
      const response = await executeCopilotCommand(
        { command: 'thread.observe', workspaceId: scope.workspaceId, threadId: accepted.threadId },
        scope.actorUserId,
        cancellation.signal
      )
      const events: CopilotThreadEvent[] = []
      const observing = (async () => {
        for await (const data of readSseData(response.body!, { signal: cancellation.signal }))
          events.push(JSON.parse(data))
      })()
      try {
        await captured.promise
        await executeJob(accepted.runId)
        m.retrieveRun.mockResolvedValue({ isCompleted: true })
        expect(await readCopilotJob(scope, accepted.threadId)).toMatchObject({ status: 'success' })
        await new Promise((resolve) => setTimeout(resolve, 2 * COPILOT_CANCELLATION_POLL_INTERVAL))
        const earlyStatus = events.some((event) => event.type === 'thread.status')
        release.resolve()
        if (pause === 'source history') await observing
        await vi.waitFor(
          () => {
            expect(events.filter((event) => event.type === 'thread.history')).toHaveLength(
              mode === 'local' ? 1 : 2
            )
            expect(events.some((event) => event.type === 'thread.status')).toBe(true)
          },
          { timeout: 3 * COPILOT_CANCELLATION_POLL_INTERVAL }
        )
        expect(earlyStatus).toBe(pause === 'source history')
        expect(events.at(-1)).toMatchObject({
          type: 'thread.status',
          status: 'success',
        })
        expect(events.filter((event) => event.type === 'thread.status')).toHaveLength(1)
        const histories = events.filter((event) => event.type === 'thread.history')
        expect.soft(histories.at(-1)).toMatchObject({
          activeRunId: null,
          result: {
            items: expect.arrayContaining([expect.objectContaining({ role: 'assistant' })]),
          },
        })
        for (const history of histories) expect.soft(history).not.toHaveProperty('interruptedRunId')
        const { browser, post } = mockBrowser(accepted.threadId)
        post.mockResolvedValueOnce(Response.json(accepted, { status: 202 })).mockResolvedValueOnce(
          new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
            headers: { 'Content-Type': 'text/event-stream' },
          })
        )
        expect.soft(await browser.getState().sendMessage('Original request🔥')).toBe(true)
        expect(browser.getState()).toMatchObject({
          error: null,
          isSendingMessage: false,
          messages: expect.arrayContaining([
            expect.objectContaining({
              role: 'assistant',
              content: 'Completed while history was delayed',
            }),
          ]),
        })
        expect(post).toHaveBeenCalledTimes(2)
      } finally {
        release.resolve()
        cancellation.abort()
        await observing.catch((error) => {
          if (error.name !== 'AbortError') throw error
        })
      }
    }
  )

  it.each(['empty', 'local', 'trigger'] as const)(
    "stops idle %s ownership polling while discovering another tab's job",
    async (mode) => {
      m.triggerState.mockResolvedValue({ mode: mode === 'empty' ? 'local' : mode })
      setModel({ text: 'Earlier answer' })
      const threadId = crypto.randomUUID()
      await m.memory.createThread({ threadId, ...nativeConversationIdentity(scope) })
      if (mode !== 'empty') await message({ threadId })
      const { browser, post, chat } = mockBrowser(threadId)
      const ownership = await import('./ownership')
      const jobs = vi.spyOn(ownership, 'readCopilotJob')
      const owners = vi.spyOn(ownership, 'readCopilotThreadOwnership')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const timeout = vi.spyOn(timers, 'setTimeout').mockImplementation(globalThis.setTimeout)
      const clear = vi.spyOn(timers, 'clearTimeout').mockImplementation(globalThis.clearTimeout)
      try {
        await browser.getState().selectChat(chat)
        expect(browser.getState()).toMatchObject({ historyError: null, error: null })
        expect(post).toHaveBeenCalledOnce()
        await vi.advanceTimersByTimeAsync(1000)
        jobs.mockClear()
        owners.mockClear()
        m.retrieveRun.mockClear()
        await vi.advanceTimersByTimeAsync(2000)
        expect(jobs).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(5000)
        expect(jobs).toHaveBeenCalledTimes(1)
        expect(owners).not.toHaveBeenCalled()
        expect(m.retrieveRun).not.toHaveBeenCalled()

        m.startJobs = false
        setModel({ text: 'Answer from the other tab' })
        const accepted = await admittedMessage({ threadId })
        const running = executeJob(accepted.runId)
        await vi.advanceTimersByTimeAsync(500)
        await running
        await vi.advanceTimersByTimeAsync(6500)
        expect(browser.getState()).toMatchObject({
          error: null,
          isSendingMessage: false,
          messages: expect.arrayContaining([
            expect.objectContaining({ role: 'assistant', content: 'Answer from the other tab' }),
          ]),
        })
        expect(m.contacts).toHaveLength(mode === 'empty' ? 1 : 2)
      } finally {
        jobs.mockRestore()
        owners.mockRestore()
        timeout.mockRestore()
        clear.mockRestore()
        vi.useRealTimers()
      }
    }
  )

  it('keeps the completed answer visible when an earlier Trigger baseline arrives', async () => {
    m.triggerState.mockResolvedValue({ mode: 'trigger' })
    m.startJobs = false
    setModel({ text: 'Completed answer visible before replay' })
    const accepted = await admittedMessage()
    const release = deferred()
    const read = vi.mocked(copilotOutput.read).getMockImplementation()!
    vi.mocked(copilotOutput.read).mockImplementation(async (...args) => {
      await release.promise
      return read(...args)
    })
    const ownerRead = vi
      .spyOn(await import('./ownership'), 'readCopilotThreadOwnership')
      .mockImplementationOnce(async (...args) => {
        await executeJob(accepted.runId)
        m.retrieveRun.mockResolvedValue({ isCompleted: true })
        return readCopilotThreadOwnership(...args)
      })
    onTestFinished(() => ownerRead.mockRestore())
    const cancellation = new AbortController()
    const response = await executeCopilotCommand(
      { command: 'thread.observe', workspaceId: scope.workspaceId, threadId: accepted.threadId },
      scope.actorUserId,
      cancellation.signal
    )
    const events = readEvents(response.body!)
    try {
      const first = (await events.next()).value
      expect(first).toMatchObject({
        type: 'thread.history',
        result: {
          items: expect.arrayContaining([expect.objectContaining({ role: 'assistant' })]),
        },
      })
      release.resolve()
      for await (const event of events) {
        if (event.type === 'thread.history')
          expect(event.result.items).toContainEqual(expect.objectContaining({ role: 'assistant' }))
        else {
          expect(event).toMatchObject({ type: 'thread.status', status: 'success' })
          break
        }
      }
    } finally {
      release.resolve()
      cancellation.abort()
      await events.return(undefined)
    }
  })

  it('reconnects to a detached Trigger response without another model call', async () => {
    m.triggerState.mockResolvedValue({ mode: 'trigger' })
    const threadId = crypto.randomUUID()
    await m.memory.createThread({
      threadId,
      resourceId: nativeConversationIdentity(scope).resourceId,
    })
    const history = Array.from({ length: 3 }, (_, i) => ({
      id: `large-history-${i}`,
      threadId,
      resourceId: nativeConversationIdentity(scope).resourceId,
      role: 'user' as const,
      createdAt: new Date(2025, 0, i + 1),
      content: {
        format: 2 as const,
        parts: [{ type: 'text' as const, text: 'x'.repeat(400_000) }],
      },
    }))
    await (await m.storage.getStore('memory'))!.saveMessages({ messages: history })
    const finish = deferred()
    setModel({
      text: (async function* () {
        yield 'First '
        await finish.promise
        yield 'answer'
      })(),
    })
    const request = new AbortController()
    const response = await executeCopilotCommand(
      {
        command: 'message',
        requestId: crypto.randomUUID(),
        workspaceId: scope.workspaceId,
        threadId,
        model: 'configured/model',
        input: { content: 'Keep answering after reload' },
      },
      scope.actorUserId,
      request.signal
    )
    const first = await response.json()
    expect(first.status).toBe('accepted')
    await vi.waitFor(() => expect(m.contacts).toHaveLength(1))
    // Trigger readers close on idle timeout even while the underlying task is active.
    vi.mocked(copilotOutput.read).mockImplementationOnce(
      async (id) =>
        new ReadableStream({
          start(controller) {
            controller.enqueue(triggerFrames.get(id)![0])
            controller.close()
          },
        }) as Awaited<ReturnType<typeof copilotOutput.read>>
    )
    const originalResponse = await executeCopilotCommand(
      { command: 'thread.observe', workspaceId: scope.workspaceId, threadId },
      scope.actorUserId,
      request.signal
    )
    const original = readEvents(originalResponse.body!)
    const firstEvents: CopilotThreadEvent[] = []
    for await (const event of original) firstEvents.push(event)
    expect(firstEvents.every((event) => event.type === 'thread.history')).toBe(true)
    expect(copilotOutput.read).toHaveBeenCalledOnce()
    expect(await readCopilotThreadRun(scope, threadId)).toBe(first.runId)
    request.abort()
    await original.return(undefined)
    expect((m.contacts[0] as any).abortSignal.aborted).toBe(false)
    m.pubsub = new EventEmitterPubSub()
    restart()

    const observation = await executeCopilotCommand(
      { command: 'thread.observe', workspaceId: scope.workspaceId, threadId },
      scope.actorUserId
    )
    const restored = readEvents<CopilotThreadEvent>(observation.body!)
    try {
      expect((await restored.next()).value).toMatchObject({
        type: 'thread.history',
        activeRunId: first.runId,
        result: { threadId, pending: [] },
      })
      let text = ''
      while (!text.includes('First')) {
        const event = (await restored.next()).value!
        if (event.type === 'thread.output' && event.event.type === 'text.delta')
          text += event.event.text
      }
      finish.resolve()
      for await (const event of restored) {
        if (event.type === 'thread.output' && event.event.type === 'text.delta')
          text += event.event.text
        if (event.type === 'thread.status' && event.runId === first.runId) {
          expect(event.status).toBe('success')
          break
        }
      }
      expect(text).toBe('First answer')
      expect(copilotOutput.read).toHaveBeenCalledWith(
        `trigger-${first.runId}`,
        expect.objectContaining({ signal: expect.any(AbortSignal) })
      )
      const job = (await readCopilotJob(scope, threadId))!
      expect(triggerFrames.get(`trigger-${first.runId}`)?.[0]).toEqual({
        type: 'thread.replay',
        jobId: first.runId,
        hash: job.replay![0],
      })
      const blobs = (await m.storage.getStore('blobs'))!
      const baseline: HistoryResponse = JSON.parse((await blobs.get(job.replay![0]))!.content).event
        .result
      expect(Buffer.byteLength(JSON.stringify(job))).toBeLessThan(4096)
      expect(baseline.items.map((item) => item.id)).toEqual([
        ...history.map((item) => item.id),
        first.messageId,
      ])
      expect(baseline.items[0].parts).toEqual(history[0].content.parts)
      expect(baseline.items.some((item) => item.role === 'assistant')).toBe(false)
      expect(m.contacts).toHaveLength(1)
      expect(m.admit).toHaveBeenCalledTimes(1)
      expect(m.accept).toHaveBeenCalledTimes(1)
      expect(await readCopilotThreadRun(scope, threadId)).toBeUndefined()
      const { result } = await command({ command: 'thread.observe', threadId })
      expect(result).toMatchObject({
        items: expect.arrayContaining([
          expect.objectContaining({
            role: 'assistant',
            parts: expect.arrayContaining([expect.objectContaining({ text: 'First answer' })]),
          }),
        ]),
      })
    } finally {
      finish.resolve()
      await restored.return(undefined)
    }
  })

  it('keeps a marker-backed run visible to reconnect and Stop until Studio drains', async () => {
    const threadId = crypto.randomUUID()
    const runId = crypto.randomUUID()
    const job = { id: runId, runId, studioGeneration: 3 }
    await m.memory.createThread({
      threadId,
      ...nativeConversationIdentity(scope),
      metadata: { copilotJob: job },
    })
    const polling = vi.spyOn(await import('./ownership'), 'readCopilotThreadOwnership')
    const release = vi.spyOn(await import('./ownership'), 'waitForCopilotRunRelease')
    const disconnected = new AbortController()
    const response = await executeCopilotCommand(
      { command: 'thread.observe', workspaceId: scope.workspaceId, threadId },
      scope.actorUserId,
      disconnected.signal
    )
    const observer = readEvents(response.body!)
    try {
      const first = (await observer.next()).value
      expect(first).toMatchObject({ type: 'thread.history', activeRunId: runId })
      expect(first).not.toHaveProperty('interruptedRunId')
      const terminal = observer.next()
      await vi.waitFor(() => expect(polling.mock.calls.length).toBeGreaterThan(1), {
        timeout: 3 * COPILOT_CANCELLATION_POLL_INTERVAL,
      })
      expect(release).not.toHaveBeenCalled()
      const stopped = vi.fn()
      const stopping = command({ command: 'cancel', threadId, runId }).then(({ result }) =>
        stopped(result)
      )
      await vi.waitFor(async () => expect(await isCopilotRunCancelled(runId)).toBe(true))
      expect(stopped).not.toHaveBeenCalled()
      expect((await readCopilotJob(scope, threadId))?.status).toBeUndefined()
      await saveCopilotJob(scope, threadId, job.id, { studioGeneration: null })
      await stopping
      expect(stopped).toHaveBeenCalledWith({ status: 'cancel_requested', runId })
      expect((await terminal).value).toMatchObject({
        type: 'thread.status',
        status: 'aborted',
        runId,
      })
    } finally {
      disconnected.abort()
      await observer.return(undefined)
      release.mockRestore()
      polling.mockRestore()
    }
  })

  it.each([
    { phase: 'admission', committed: false, cancel: false },
    { phase: 'admission', committed: true, cancel: true },
    { phase: 'retirement', committed: false, cancel: true },
    { phase: 'retirement', committed: true, cancel: true },
    { phase: 'retirement', committed: false, cancel: false },
    { phase: 'retirement', committed: true, cancel: false },
  ])(
    'retires a drained Studio marker after $phase fails (committed: $committed, Stop: $cancel)',
    async ({ phase, committed, cancel }) => {
      m.startJobs = false
      setModel(
        { tool: 'rename_workflow', args: { entityId: 'workflow', name: 'Changed' } },
        { text: 'Effect completed once' }
      )
      const accepted = await admittedMessage({ accessLevel: 'full' })
      const { threadId, runId } = accepted
      const entered = deferred()
      const effect = deferred()
      const failedWrite = deferred()
      const response = deferred()
      m.route.mockImplementationOnce(async () => {
        entered.resolve()
        await effect.promise
        return renamedWorkflow
      })
      const memory = (await m.storage.getStore('memory'))!
      const update = memory.updateThread.bind(memory)
      let injected = false
      const fault = vi.spyOn(memory, 'updateThread').mockImplementation(async (input) => {
        const marker = (input.metadata?.copilotJob as CopilotJobState | undefined)?.studioGeneration
        if (!injected && (phase === 'admission' ? typeof marker === 'number' : marker === null)) {
          injected = true
          if (committed) await update(input)
          failedWrite.resolve()
          await response.promise
          throw new Error('Studio marker response failed')
        }
        return update(input)
      })
      const running = executeJob(runId)
      let stopping: ReturnType<typeof command> | undefined
      const stopFinished = vi.fn()
      try {
        await (phase === 'admission' ? failedWrite.promise : entered.promise)
        expect((await message({ threadId })).response.status).toBe(409)
        if (cancel) {
          stopping = command({ command: 'cancel', threadId, runId }).finally(stopFinished)
          await vi.waitFor(async () =>
            expect(await readCopilotCancellation(runId)).toBe('draining')
          )
        }
        expect(stopFinished).not.toHaveBeenCalled()
        if (phase === 'retirement') {
          expect((await readCopilotJob(scope, threadId))?.studioGeneration).toEqual(
            expect.any(Number)
          )
          effect.resolve()
          await failedWrite.promise
        }
        expect(stopFinished).not.toHaveBeenCalled()
        response.resolve()
        await vi.waitFor(async () => {
          expect((await readCopilotJob(scope, threadId))?.studioGeneration ?? null).toBeNull()
        })
        await Promise.all([running, stopping])
        if (stopping) {
          expect((await stopping).result).toEqual({ status: 'cancel_requested', runId })
          expect(await readCopilotCancellation(runId)).toBe('settled')
        }
        expect(await readCopilotJob(scope, threadId)).toMatchObject({
          status: cancel ? 'aborted' : phase === 'admission' ? 'failed' : 'success',
        })
        expect(m.route).toHaveBeenCalledTimes(phase === 'retirement' ? 1 : 0)
        expect(m.contacts).toHaveLength(phase === 'retirement' && !cancel ? 2 : 1)
        m.startJobs = true
        setModel({ text: 'Ready after marker retirement' })
        expect((await message({ threadId })).result).toMatchObject({
          text: 'Ready after marker retirement',
        })
      } finally {
        effect.resolve()
        response.resolve()
        fault.mockRestore()
        if ((await readCopilotJob(scope, threadId))?.studioGeneration != null)
          await saveCopilotJob(scope, threadId, runId, { studioGeneration: null })
        await Promise.all([running, stopping])
      }
    }
  )

  it('retires an admission marker whose commit outlives its failed response and lease', async () => {
    const threadId = crypto.randomUUID()
    const runId = crypto.randomUUID()
    await m.memory.createThread({
      threadId,
      ...nativeConversationIdentity(scope),
      metadata: { copilotJob: { id: runId, runId } },
    })
    const worker = await claimCopilotThread(scope, threadId, runId, runId)
    await worker.handoff()
    const memory = (await m.storage.getStore('memory'))!
    const workflows = (await m.storage.getStore('workflows'))!
    const update = memory.updateThread.bind(memory)
    const checked = deferred()
    const response = deferred()
    const commit = deferred()
    let pendingCommit: Promise<unknown> | undefined
    const write = vi.spyOn(memory, 'updateThread').mockImplementation(async (input) => {
      if (
        !pendingCommit &&
        typeof (input.metadata?.copilotJob as CopilotJobState)?.studioGeneration === 'number'
      ) {
        // Model a native PG write already holding its fence's FOR SHARE lock through commit.
        pendingCommit = commit.promise.then(() => update(input))
        checked.resolve()
        await response.promise
        throw new Error('Admission response lost before commit')
      }
      return update(input)
    })
    const barrierEntered = deferred()
    const barriers = (['raiseRunFence', 'retireRunFence'] as const).map((method) => {
      const native = memory[method].bind(memory)
      return vi.spyOn(memory, method).mockImplementation(async (fence) => {
        if (pendingCommit) {
          barrierEntered.resolve()
          await pendingCommit
        }
        return native(fence)
      })
    })
    const claimed = vi.spyOn(await import('./ownership'), 'claimCopilotThread')
    const renew = vi.spyOn(workflows, 'renewRunOwnership')
    const finished = vi.fn()
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setInterval', 'clearInterval'] })
    const operation = handleCopilotWorkerOperation(
      { ...scope, threadId, runId, jobId: runId },
      'tool',
      {
        target: {
          threadId,
          runId,
          ...nativeConversationIdentity(scope),
          toolName: 'rename_workflow',
          toolCallId: 'pending-admission',
        },
        stage: 'studio',
        fence: worker.fence,
      }
    ).catch(finished)
    try {
      await checked.promise
      const studio = await claimed.mock.results[0].value
      const error = new Error('Studio lease renewal failed')
      renew.mockRejectedValueOnce(error)
      await vi.advanceTimersByTimeAsync(THREAD_LEASE_MS / 3)
      expect(studio.signal.reason).toBe(error)
      expect((await readCopilotJob(scope, threadId))?.studioGeneration).toBeUndefined()
      response.resolve()
      await barrierEntered.promise
      expect(finished).not.toHaveBeenCalled()
      commit.resolve()
      await pendingCommit
      await operation
      expect(finished).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ message: 'Admission response lost before commit' })
      )
      expect((await readCopilotJob(scope, threadId))?.studioGeneration).toBeNull()
      expect(m.route).not.toHaveBeenCalled()
      expect((await command({ command: 'cancel', threadId, runId })).result).toEqual({
        status: 'cancel_requested',
        runId,
      })
      setModel({ text: 'Ready after pending commit' })
      expect((await message({ threadId })).result).toMatchObject({
        text: 'Ready after pending commit',
      })
    } finally {
      response.resolve()
      commit.resolve()
      await operation
      write.mockRestore()
      barriers.forEach((spy) => spy.mockRestore())
      claimed.mockRestore()
      renew.mockRestore()
      await worker.release()
      vi.useRealTimers()
    }
  })

  it('holds Stop and successor work through Studio lease loss, observer disconnect and effect cleanup', async () => {
    m.startJobs = false
    setModel({ tool: 'rename_workflow', args: { entityId: 'workflow', name: 'Changed' } })
    const entered = deferred()
    const effect = deferred()
    const cleaning = deferred()
    const cleanup = deferred()
    m.route.mockImplementationOnce(async () => {
      entered.resolve()
      try {
        await effect.promise
        return renamedWorkflow
      } finally {
        cleaning.resolve()
        await cleanup.promise
      }
    })
    const disconnect = deferred()
    const disconnected = deferred()
    const nativeFetch = globalThis.fetch
    let toolCallback = 0
    const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (JSON.parse(String(init?.body)).operation !== 'tool') return nativeFetch(input, init)
      toolCallback = m.after.mock.calls.length
      const response = await nativeFetch(input, init)
      if (response.body && response.headers.get('content-type')?.includes('text/event-stream')) {
        const reader = response.body.getReader()
        await reader.read()
        await disconnect.promise
        await reader.cancel()
        reader.releaseLock()
        disconnected.resolve()
      }
      return response
    })
    const workflows = (await m.storage.getStore('workflows'))!
    const renew = vi.spyOn(workflows, 'renewRunOwnership')
    const ownerReads = vi.spyOn(workflows, 'getRunOwnership')
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setInterval', 'clearInterval'] })
    let running: Promise<void> | undefined
    let stopping: ReturnType<typeof command> | undefined
    try {
      const accepted = await admittedMessage({ accessLevel: 'full' })
      const { threadId, runId } = accepted
      running = executeJob(runId)
      await entered.promise
      const owner = (await readCopilotThreadOwnership(scope, threadId))!
      const afterFinished = vi.fn()
      const registered = m.after.mock.results[toolCallback].value!.then(afterFinished)
      const leaseError = new Error('Lost Studio lease renewal')
      renew.mockRejectedValueOnce(leaseError)
      await vi.advanceTimersByTimeAsync(THREAD_LEASE_MS / 2)
      expect(m.route.mock.calls[0][2].signal.reason).toBe(leaseError)
      restart()
      const stopFinished = vi.fn()
      stopping = command({ command: 'cancel', threadId, runId }).finally(stopFinished)
      await vi.waitFor(async () => expect(await readCopilotCancellation(runId)).toBe('draining'))
      expect(await readCopilotThreadOwnership(scope, threadId)).toMatchObject({ live: true })
      await vi.advanceTimersByTimeAsync(THREAD_LEASE_MS)
      expect(await readCopilotThreadOwnership(scope, threadId)).toMatchObject({ live: false })
      // Let Stop inspect the expired lease while the tool still owns the open response.
      ownerReads.mockClear()
      await vi.waitFor(() => expect(ownerReads).toHaveBeenCalled(), {
        timeout: 3 * COPILOT_CANCELLATION_POLL_INTERVAL,
      })
      disconnect.resolve()
      await disconnected.promise
      expect((await message({ threadId })).response.status).toBe(409)
      expect(stopFinished).not.toHaveBeenCalled()
      expect(afterFinished).not.toHaveBeenCalled()
      effect.resolve()
      await cleaning.promise
      const held = await readCopilotJob(scope, threadId)
      expect(held).toMatchObject({ id: runId, studioGeneration: owner.generation })
      expect(held?.status).toBeUndefined()
      expect(await workflows.getWorkflowRunById({ runId })).not.toBeNull()
      expect((await message({ threadId })).response.status).toBe(409)
      expect(await readCopilotCancellation(runId)).toBe('draining')
      expect(stopFinished).not.toHaveBeenCalled()
      expect(afterFinished).not.toHaveBeenCalled()
      cleanup.resolve()
      await Promise.all([registered, running, stopping])
      expect((await stopping).result).toEqual({ status: 'cancel_requested', runId })
      expect(await readCopilotCancellation(runId)).toBe('settled')
      expect(await readCopilotJob(scope, threadId)).toMatchObject({
        status: 'aborted',
        studioGeneration: null,
      })
      expect(await workflows.getWorkflowRunById({ runId })).toBeNull()
      expect(m.route).toHaveBeenCalledOnce()
      expect(m.contacts).toHaveLength(1)
      m.startJobs = true
      setModel({ text: 'Ready after Stop' })
      expect((await message({ threadId })).result).toMatchObject({ text: 'Ready after Stop' })
    } finally {
      disconnect.resolve()
      effect.resolve()
      cleanup.resolve()
      await Promise.all([running, stopping])
      ownerReads.mockRestore()
      renew.mockRestore()
      transport.mockRestore()
      vi.useRealTimers()
    }
  })

  it.each([
    { kind: 'workflow', phase: 'write', delivery: 'received', committed: true },
    { kind: 'workflow', phase: 'write', delivery: 'lost', committed: true },
    { kind: 'workflow', phase: 'write', delivery: 'lost', committed: false },
    { kind: 'entity', phase: 'write', delivery: 'expired', committed: true },
    { kind: 'entity', phase: 'write', delivery: 'expired', committed: false },
    { kind: 'dashboard', phase: 'write', delivery: 'expired', committed: true },
    { kind: 'dashboard', phase: 'write', delivery: 'expired', committed: false },
    { kind: 'workflow', phase: 'pre-claim flush', delivery: 'lost', committed: false },
    { kind: 'dashboard', phase: 'pre-claim drain', delivery: 'expired', committed: false },
    { kind: 'dashboard', phase: 'post-commit cleanup', delivery: 'expired', committed: true },
  ])(
    'retains a $kind edit until settlement (phase: $phase, response: $delivery, commit: $committed)',
    async ({ kind, phase, delivery, committed }) => {
      m.startJobs = false
      const fields = { description: 'Updated skill', content: 'Use the updated process.' }
      const content = createDefaultDashboardLayoutProjection()
      const entityId = kind === 'entity' ? 'skill' : kind === 'dashboard' ? 'layout' : 'workflow'
      const entityDocument =
        kind === 'entity'
          ? JSON.stringify(fields)
          : kind === 'dashboard'
            ? JSON.stringify({ layout: { type: 'panel', widget: { key: 'data_chart' } } })
            : 'flowchart TD\n  fn1[Function]'
      setModel({
        tool:
          kind === 'entity' ? 'edit_skill' : kind === 'dashboard' ? 'edit_layout' : 'edit_workflow',
        args: { entityId, entityDocument },
      })
      const entered = deferred()
      const finish = deferred()
      const persisted = vi.fn()
      const lost = deferred()
      const admission = deferred()
      const settleMutation = vi.fn()
      const actual =
        phase === 'write' ? undefined : await import('@/lib/yjs/server/mutation-idempotency')
      let mutation: import('@/lib/yjs/server/mutation-idempotency').RealtimeMutation | undefined
      const result = !committed
        ? { success: false }
        : kind === 'entity'
          ? fields
          : kind === 'dashboard'
            ? content
            : { success: true }
      const { queueDocumentMutation } = await import('@/socket-server/yjs/upstream-utils')
      const writing = (async () => {
        if (!actual) {
          await finish.promise
          if (committed) persisted()
          return result
        }
        await admission.promise
        if (!mutation) throw new Error('Missing remote mutation identity')
        return queueDocumentMutation(entityId, {}, async () => {
          entered.resolve()
          if (phase !== 'post-commit cleanup') await finish.promise
          try {
            await db.transaction(async (tx) => {
              const record = await actual.beginRealtimeMutationTransaction(
                tx,
                { ...mutation!, serializeResult: () => JSON.stringify(result) },
                30_000
              )
              if (committed) persisted()
              return record(result)
            })
          } catch (error) {
            if (committed) throw error
            expect(error).toMatchObject({ status: 408 })
            await actual.settleRealtimeMutation(mutation!, JSON.stringify(result))
          }
          if (phase === 'post-commit cleanup') await finish.promise
          return result
        })
      })()
      m.fetch.mockImplementation((url, init: RequestInit) => {
        if (new URL(String(url)).pathname.endsWith('/receipt')) {
          const headers = new Headers(init.headers)
          return settleMutation(mutation, '{"success":false}').then((receipt: string) =>
            Response.json({ requestId: headers.get('x-yjs-request-id'), receipt })
          )
        }
        if (actual && !mutation) {
          const headers = new Headers(init.headers)
          mutation = actual.createRealtimeMutation({
            requestId: headers.get('x-yjs-request-id')!,
            deadline: headers.get('x-yjs-deadline')!,
            method: init.method!,
            pathname: new URL(String(url)).pathname,
            actorUserId: headers.get('x-yjs-actor-user-id')!,
            body: JSON.parse(String(init.body)),
          })
          admission.resolve()
        }
        if (!actual) entered.resolve()
        return new Promise<Response>((resolve, reject) => {
          if (delivery === 'lost') lost.promise.then(() => reject(new TypeError('response lost')))
          else
            writing.then(
              (result) =>
                resolve(
                  Response.json(
                    kind === 'entity'
                      ? { fields: result }
                      : kind === 'dashboard'
                        ? { content: result }
                        : result
                  )
                ),
              reject
            )
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
        })
      })
      if (actual)
        settleMutation.mockImplementation((request, refusal) =>
          queueDocumentMutation(entityId, { editsDocument: false }, () =>
            actual.settleRealtimeMutation(request, refusal)
          )
        )
      else if (delivery !== 'received')
        settleMutation
          .mockRejectedValueOnce(new Error('confirmation unavailable'))
          .mockImplementationOnce(async () => JSON.stringify(await writing))
      const {
        applyWorkflowPatchInSocketServer,
        applyEntityStateInSocketServer,
        applyDashboardLayoutEditInSocketServer,
      } = await import('@/lib/yjs/server/snapshot-bridge')
      m.route.mockImplementationOnce(async (_name, _args, context) => {
        if (kind === 'entity') {
          const saved = await applyEntityStateInSocketServer(
            entityId,
            'skill',
            scope.workspaceId!,
            context.userId,
            fields
          )
          return {
            success: true,
            workspaceId: scope.workspaceId,
            entityKind: 'skill',
            entityId,
            entityName: 'Changed',
            documentFormat: 'tg-skill-document-v1',
            entityDocument: JSON.stringify(saved),
          }
        }
        if (kind === 'dashboard') {
          const saved = await applyDashboardLayoutEditInSocketServer({
            entityId,
            workspaceId: scope.workspaceId!,
            ownerUserId: context.userId,
            entityDocument,
            removedPanelIds: [],
            expectedReviewBaseStateHash: 'reviewed',
          })
          return {
            success: true,
            workspaceId: scope.workspaceId,
            ownerUserId: context.userId,
            entityKind: 'dashboard_layout',
            entityId,
            entityName: 'Changed',
            documentFormat: 'tg-dashboard-layout-document-v3',
            entityDocument: JSON.stringify(saved),
          }
        }
        await applyWorkflowPatchInSocketServer(entityId, context.userId, { variables: {} })
        return {
          entityKind: 'workflow',
          entityId,
          entityName: 'Changed',
          documentFormat: 'tg-workflow-graph-mermaid-v1',
          entityDocument,
        }
      })
      const accepted = await admittedMessage({ accessLevel: 'full' })
      const { threadId, runId } = accepted
      vi.useFakeTimers({
        toFake: [
          'Date',
          'performance',
          'setInterval',
          'clearInterval',
          'setTimeout',
          'clearTimeout',
        ],
      })
      const nativeTimeout = AbortSignal.timeout
      const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((milliseconds) => {
        if (milliseconds !== 10_000 && kind === 'workflow' && !actual)
          return nativeTimeout(milliseconds)
        const controller = new AbortController()
        setTimeout(
          () => controller.abort(new DOMException('Timed out', 'TimeoutError')),
          milliseconds
        )
        return controller.signal
      })
      let running: Promise<void> | undefined
      let stopping: ReturnType<typeof command> | undefined
      const stopped = vi.fn()
      const requestStop = async () => {
        stopping = stopRun(accepted).finally(stopped)
        await vi.waitFor(async () => expect(await readCopilotCancellation(runId)).toBe('draining'))
      }
      try {
        running = executeJob(runId)
        await entered.promise
        if (delivery === 'expired') {
          await vi.advanceTimersByTimeAsync((kind === 'entity' ? 40_000 : 70_000) + 251)
        } else if (actual) {
          lost.resolve()
          await vi.advanceTimersByTimeAsync(10_001)
        } else {
          await requestStop()
          if (delivery === 'lost') lost.resolve()
          await vi.advanceTimersByTimeAsync(10_001)
        }
        const owner = await readCopilotThreadOwnership(scope, threadId)
        expect(owner).toMatchObject({ live: true, ownerId: runId })
        expect((await readCopilotJob(scope, threadId))?.studioGeneration).toBe(owner!.generation)
        if (delivery === 'expired' || actual) {
          await requestStop()
        }
        const workflows = (await m.storage.getStore('workflows'))!
        expect(await workflows.getWorkflowRunById({ runId })).not.toBeNull()
        expect((await message({ threadId })).response.status).toBe(409)
        expect(stopped).not.toHaveBeenCalled()
        expect(persisted).toHaveBeenCalledTimes(phase === 'post-commit cleanup' ? 1 : 0)
        if (actual) {
          expect(settleMutation).toHaveBeenCalled()
          const record = m.mutations.get(`yjs-mutation:${mutation!.requestId}`)
          if (phase === 'post-commit cleanup')
            expect(record?.result).toMatchObject({ result: JSON.stringify(result) })
          else expect(record).toBeUndefined()
        } else expect(settleMutation).toHaveBeenCalledTimes(delivery === 'received' ? 0 : 2)
        const path =
          kind === 'entity'
            ? '/internal/yjs/entities/skill/apply-state'
            : kind === 'dashboard'
              ? '/internal/yjs/dashboard-layouts/layout/edit'
              : '/internal/yjs/workflows/workflow/apply-state'
        const headers = m.fetch.mock.calls.map(([, init]) => new Headers(init.headers))
        expect(new Set(headers.map((value) => value.get('x-yjs-request-id'))).size).toBe(1)
        expect(new Set(headers.map((value) => value.get('x-yjs-deadline'))).size).toBe(1)
        for (const [url, init] of m.fetch.mock.calls) {
          expect(new URL(String(url)).pathname.replace(/\/receipt$/, '')).toBe(path)
          expect(new Headers(init.headers).get('x-yjs-actor-user-id')).toBe(scope.actorUserId)
          expect(init.method).toBe('POST')
          if (kind !== 'workflow')
            expect(JSON.parse(init.body)).toMatchObject({ workspaceId: scope.workspaceId })
          if (kind === 'dashboard')
            expect(JSON.parse(init.body)).toMatchObject({ ownerUserId: scope.actorUserId })
        }
        if (actual) {
          await vi.advanceTimersByTimeAsync(30_001)
          expect((await stopping)?.response.status).toBe(503)
          expect(await readCopilotCancellation(runId)).toBe('draining')
          expect((await readCopilotJob(scope, threadId))?.studioGeneration).toBe(owner!.generation)
          expect(await workflows.getWorkflowRunById({ runId })).not.toBeNull()
          expect((await message({ threadId })).response.status).toBe(409)
          const record = m.mutations.get(`yjs-mutation:${mutation!.requestId}`)
          if (phase === 'post-commit cleanup')
            expect(record?.result).toMatchObject({ result: JSON.stringify(result) })
          else expect(record).toBeUndefined()
          stopping = command({ command: 'cancel', threadId, runId })
        }
        finish.resolve()
        if (actual) await vi.advanceTimersByTimeAsync(250)
        await Promise.all([running, stopping])
        expect((await stopping)?.result).toEqual({ status: 'cancel_requested', runId })
        expect(await readCopilotCancellation(runId)).toBe('settled')
        expect(await workflows.getWorkflowRunById({ runId })).toBeNull()
        expect((await readCopilotJob(scope, threadId))?.studioGeneration).toBeNull()
        expect(persisted).toHaveBeenCalledTimes(committed ? 1 : 0)
        if (actual)
          await expect(actual.inspectRealtimeMutation(mutation!)).resolves.toBe(
            JSON.stringify(result)
          )
        const editRequests = m.fetch.mock.calls.filter(
          ([url]) => !new URL(String(url)).pathname.endsWith('/receipt')
        )
        expect(editRequests).toHaveLength(1)
        expect(m.fetch.mock.calls.length - editRequests.length).toBe(
          settleMutation.mock.calls.length
        )
        expect(m.route).toHaveBeenCalledOnce()
        expect(m.dispatch).toHaveBeenCalledOnce()
        expect(m.cancelInsert).toHaveBeenCalledTimes(actual ? 2 : 1)
        expect(m.contacts).toHaveLength(1)
        m.startJobs = true
        setModel({ text: 'Ready after the workflow save' })
        expect((await message({ threadId })).result).toMatchObject({
          text: 'Ready after the workflow save',
        })
      } finally {
        lost.resolve()
        finish.resolve()
        await Promise.all([running, stopping])
        timeout.mockRestore()
        vi.useRealTimers()
      }
    }
  )

  it.each(['expired before observation', 'expired after preflight', 'released after preflight'])(
    'settles a preflight owner %s and continues the same conversation without replay',
    async (outcome) => {
      const threadId = crypto.randomUUID()
      await m.memory.createThread({ threadId, ...nativeConversationIdentity(scope) })
      vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
      const abandoned = await claimCopilotThread(scope, threadId, 'preflight-run')
      const owner = (await readCopilotThreadOwnership(scope, threadId))!
      if (outcome === 'expired before observation')
        vi.setSystemTime(owner.leaseExpiresAt!.getTime() + 1)
      try {
        const response = await executeCopilotCommand(
          { command: 'thread.observe', workspaceId: scope.workspaceId, threadId },
          scope.actorUserId
        )
        const observer = readEvents<CopilotThreadEvent>(response.body!)
        try {
          let snapshot = (await observer.next()).value
          if (outcome !== 'expired before observation') {
            expect(snapshot).toMatchObject({ type: 'thread.history', activeRunId: 'preflight-run' })
            await observer.return(undefined)
            if (outcome === 'released after preflight') await abandoned.release()
            else vi.setSystemTime(owner.leaseExpiresAt!.getTime() + 1)
            const refreshed = await executeCopilotCommand(
              { command: 'thread.observe', workspaceId: scope.workspaceId, threadId },
              scope.actorUserId
            )
            const reconnected = readEvents<CopilotThreadEvent>(refreshed.body!)
            try {
              snapshot = (await reconnected.next()).value
            } finally {
              await reconnected.return(undefined)
            }
          }
          expect(snapshot).toMatchObject({ type: 'thread.history', activeRunId: null })
          if (outcome === 'released after preflight')
            expect(snapshot).not.toHaveProperty('interruptedRunId')
          else expect(snapshot).toHaveProperty('interruptedRunId', 'preflight-run')
          expect(await readCopilotThreadRun(scope, threadId)).toBeUndefined()
          expect(m.contacts).toHaveLength(0)
          expect(m.accept).not.toHaveBeenCalled()
        } finally {
          await observer.return(undefined)
        }
        setModel({ text: 'Continue here' })
        expect((await message({ threadId })).result).toMatchObject({
          status: 'success',
          threadId,
          text: 'Continue here',
        })
        expect(m.contacts).toHaveLength(1)
        expect(m.accept).toHaveBeenCalledOnce()
        const successor = await readCopilotThreadOwnership(scope, threadId)
        expect(successor!.generation).toBeGreaterThan(owner.generation)
        await expect(abandoned.renew()).rejects.toMatchObject({ status: 409 })
        await abandoned.release()
        expect(await readCopilotThreadOwnership(scope, threadId)).toEqual(successor)
      } finally {
        await abandoned.release()
        vi.useRealTimers()
      }
    }
  )

  it.each(['authorization', 'dispatch'])(
    'does not start generation when cancelled during %s',
    async (stage) => {
      const controller = new AbortController()
      const reason = new DOMException('Request cancelled', 'AbortError')
      setModel({ text: 'Must not run' })
      const stop = async () => {
        controller.abort(reason)
        return { hasAccess: true }
      }
      const dispatch =
        stage === 'dispatch'
          ? vi.spyOn(runtime, 'getNativeMemoryStore').mockImplementationOnce(async () => {
              controller.abort(reason)
              return (await m.storage.getStore('memory'))!
            })
          : undefined
      if (stage === 'authorization') m.access.mockImplementationOnce(stop)
      try {
        const response = await executeCopilotCommand(
          {
            command: 'message',
            requestId: crypto.randomUUID(),
            workspaceId: scope.workspaceId,
            model: 'configured/model',
            input: { content: 'Do not generate after cancellation' },
          },
          scope.actorUserId,
          controller.signal
        )
        expect(response.status).toBe(503)
        expect(await response.json()).toMatchObject({ status: 'failed' })
        expect(m.contacts).toEqual([])
        expect(m.admit).not.toHaveBeenCalled()
        expect(m.accept).not.toHaveBeenCalled()
        expect(await threadClaims()).toHaveLength(0)
      } finally {
        dispatch?.mockRestore()
      }
    }
  )
  it.each([409, 422])(
    'refuses unavailable admin configuration (%i) before claiming a thread or inference',
    async (status) => {
      m.resolve.mockRejectedValueOnce(new NativeTargetError('Copilot model unavailable', status))
      setModel({ text: 'Must not run' })
      expect((await message()).result).toMatchObject({ status: 'failed' })
      expect(m.contacts).toHaveLength(0)
      expect(await threadClaims()).toHaveLength(0)
      expect(m.admit).not.toHaveBeenCalled()
      expect(createNativeModel).not.toHaveBeenCalled()
    }
  )
  it('retains the next prompt but refuses inference after key removal even when the Agent is warm', async () => {
    setModel({ text: 'Finished before key removal' }, { text: 'Must not run' })
    const initial = (await message()).result
    if (initial.status !== 'success') throw new Error(JSON.stringify(initial))
    const agent = m.agent
    const history = (await command({ command: 'thread.observe', threadId: initial.threadId }))
      .result
    if (history.status !== 'history') throw new Error(JSON.stringify(history))
    const admissions = m.admit.mock.calls.length
    const charges = m.accept.mock.calls.length
    const models = vi.mocked(createNativeModel).mock.calls.length
    m.resolve.mockRejectedValue(new NativeTargetError('The Copilot API key is not configured', 409))

    expect((await message({ threadId: initial.threadId })).result).toMatchObject({
      status: 'failed',
      error: { code: 'STALE_TARGET', message: 'The Copilot API key is not configured' },
    })
    expect(m.agent).toBe(agent)
    expect(m.resolve).toHaveBeenCalledTimes(2)
    expect(m.contacts).toHaveLength(1)
    expect(createNativeModel).toHaveBeenCalledTimes(models)
    expect(m.admit).toHaveBeenCalledTimes(admissions)
    expect(m.accept).toHaveBeenCalledTimes(charges)
    expect(m.route).not.toHaveBeenCalled()
    expect([...m.receipts.keys()].filter((id) => id.startsWith('copilot:effect:'))).toEqual([])
    expect(
      [...m.mutations.values()].filter((row) => row.namespace === 'copilot-usage')
    ).toHaveLength(charges)
    expect(await threadClaims()).toHaveLength(0)
    expect(
      (await command({ command: 'thread.observe', threadId: initial.threadId })).result
    ).toMatchObject({
      ...history,
      items: [
        ...history.items,
        { role: 'user', parts: [{ type: 'text', text: 'Original request🔥' }] },
      ],
    })
  })
  it('pages ordered history through the authenticated Studio route without dispatch', async () => {
    const post = (body: CopilotRequest) =>
      handleStudioRequest(
        new NextRequest('https://studio.test/api/copilot/native', {
          method: 'POST',
          body: JSON.stringify(body),
        })
      )
    m.session.mockResolvedValue({ user: { id: scope.actorUserId } })
    const list = { command: 'threads.list', workspaceId: scope.workspaceId } as const
    const store = (await m.storage.getStore('memory'))!
    const resourceId = nativeConversationIdentity(scope).resourceId
    for (let i = 0; i < 125; i++)
      await store.saveThread({
        thread: {
          id: `thread-${i}`,
          resourceId,
          title: '',
          createdAt: new Date(i * 1000),
          updatedAt: new Date(i * 1000),
        },
      })
    await store.saveThread({
      thread: {
        id: 'foreign',
        resourceId: 'another-resource',
        title: '',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    })
    const threads: CopilotResponse = await (await post(list)).json()
    if (threads.status !== 'threads') throw new Error(JSON.stringify(threads))
    expect(threads.items.map((thread) => thread.id)).toEqual(
      Array.from({ length: 125 }, (_, i) => `thread-${124 - i}`)
    )
    await store.saveMessages({
      messages: Array.from({ length: 125 }, (_, i) => ({
        id: `message-${i}`,
        threadId: 'thread-0',
        resourceId,
        role: i % 2 ? ('assistant' as const) : ('user' as const),
        // Equal timestamps straddle the initial 40-message boundary.
        createdAt: new Date((i === 85 ? 84 : i) * 1000),
        content: { format: 2 as const, parts: [{ type: 'text' as const, text: `Message ${i}` }] },
      })),
    })
    const observe = {
      command: 'thread.observe',
      workspaceId: scope.workspaceId,
      threadId: 'thread-0',
    } as const
    const events = readEvents((await post(observe)).body!)
    const first = (await events.next()).value
    await events.return(undefined)
    if (first?.type !== 'thread.history') throw new Error('Expected native thread history')
    expect(first.result.items).toHaveLength(40)
    let items = first.result.items
    const through = items[0]!.createdAt
    const pageRequest = { ...observe, command: 'thread.page', through, page: 1 } as const
    await store.saveMessages({
      messages: [
        {
          id: 'new-arrival',
          threadId: 'thread-0',
          resourceId,
          role: 'user',
          createdAt: new Date(),
          content: { format: 2, parts: [{ type: 'text', text: 'New' }] },
        },
      ],
    })
    let hasMore = first.result.hasMore
    for (let page = 0; hasMore && page <= 3; page++) {
      const older = await (await post({ ...pageRequest, page })).json()
      expect(older.status).toBe('history.page')
      expect(older.items.length).toBeLessThanOrEqual(40)
      const known = new Set(items.map((item) => item.id))
      items = [...older.items.filter((item: { id: string }) => !known.has(item.id)), ...items]
      hasMore = older.hasMore
    }
    expect(hasMore).toBe(false)
    expect(items.map((message) => message.id).sort()).toEqual(
      Array.from({ length: 125 }, (_, i) => `message-${i}`).sort()
    )
    expect(items.map(({ createdAt }) => createdAt)).toEqual(
      Array.from({ length: 125 }, (_, i) => new Date((i === 85 ? 84 : i) * 1000).toISOString())
    )
    expect(items.slice(0, 2)).toMatchObject([
      { role: 'user', parts: [{ type: 'text', text: 'Message 0' }] },
      { role: 'assistant', parts: [{ type: 'text', text: 'Message 1' }] },
    ])
    expect(await (await post({ ...list, workspaceId: 'another-workspace' })).json()).toEqual({
      status: 'threads',
      items: [],
    })
    expect((await post({ ...pageRequest, workspaceId: 'another-workspace' })).status).toBe(404)
    m.session.mockResolvedValue({ user: { id: 'another-actor' } })
    expect(await (await post(list)).json()).toEqual({ status: 'threads', items: [] })
    expect((await post(observe)).status).toBe(404)
    expect((await post(pageRequest)).status).toBe(404)
    expect(m.dispatch).not.toHaveBeenCalled()
    expect(m.contacts).toHaveLength(0)
  })
  it('persists large image history across Trigger workers before the next turn', async () => {
    m.triggerState.mockResolvedValue({ mode: 'trigger' })
    const image = `data:image/png;base64,${Buffer.alloc(800 * 1024).toString('base64')}`
    setModel({ text: 'Known answer🔥' }, { text: 'Follow-up answer' })
    const { result } = await message({
      input: {
        content: [
          { type: 'text', text: 'Original request🔥' },
          {
            type: 'image',
            image,
            mediaType: 'image/png',
          },
        ],
      },
    })
    expect(result).toMatchObject({
      status: 'success',
      text: 'Known answer🔥',
    })
    if (result.status !== 'success') throw new Error(JSON.stringify(result))
    restart()
    const history = (
      await command({
        command: 'thread.observe',
        threadId: result.threadId,
      })
    ).result
    expect(history.status).toBe('history')
    if (history.status !== 'history') throw new Error(JSON.stringify(history))
    expect(history.items[0].parts).toContainEqual(
      expect.objectContaining({
        type: 'file',
        data: image,
        mimeType: 'image/png',
      })
    )
    expect(JSON.stringify(history.items)).toContain('Known answer🔥')
    const next = (await message({ threadId: result.threadId, input: { content: 'Follow up' } }))
      .result
    expect(next).toMatchObject({ status: 'success', text: 'Follow-up answer' })
    expect(JSON.stringify(m.contacts[1])).toContain('Original request🔥')
    expect(m.accept).toHaveBeenCalledTimes(2)
    expect(m.fetch).not.toHaveBeenCalled()
  })

  it.each(['success', 'refused', 'error'] as const)(
    'continues after a server read (%s)',
    async (outcome) => {
      const workspaceId = '550e8400-e29b-41d4-a716-446655440000'
      const failed = outcome !== 'success'
      const text = failed ? 'The lookup failed.' : 'One known workflow'
      setModel({ tool: 'list_workflows', args: { workspaceId } }, { text })
      if (failed)
        m.route.mockRejectedValueOnce(
          outcome === 'refused'
            ? new NativeTargetError('Workflow service unavailable', 404)
            : new Error('Database failure with admin-key')
        )
      else
        m.route.mockResolvedValueOnce({
          entityKind: 'workflow',
          entities: [{ entityId: 'workflow', entityName: 'Known' }],
          count: 1,
        })
      const { result } = await message({ scope: { ...scope, workspaceId }, accessLevel: 'full' })
      expectWorkspaceScope(m.contacts[0], workspaceId)
      expect(result).toMatchObject({
        status: 'success',
        text,
      })
      expect(m.route).toHaveBeenCalledExactlyOnceWith(
        'list_workflows',
        { workspaceId },
        expect.objectContaining({ userId: 'actor', workspaceId })
      )
      expect(m.admit).toHaveBeenCalledTimes(2)
      expect(m.accept).toHaveBeenCalledTimes(2)
      expect(m.contacts).toHaveLength(2)
      if (failed)
        expect(JSON.stringify(m.contacts[1])).toContain(
          outcome === 'refused' ? 'Workflow service unavailable' : 'Server tool execution failed'
        )
      expect(JSON.stringify(m.contacts)).not.toContain('Database failure with admin-key')
      expect(await threadClaims()).toHaveLength(0)
      expect(createNativeModel).toHaveBeenCalledExactlyOnceWith(
        {
          providerId: 'configured',
          modelId: 'model',
          apiKey: 'admin-key',
        },
        undefined
      )
      expect(m.fetch).not.toHaveBeenCalled()
      if (result.status !== 'success') throw new Error(JSON.stringify(result))
      const history = (
        await command({
          scope: { ...scope, workspaceId },
          command: 'thread.observe',
          threadId: result.threadId,
        })
      ).result
      if (history.status !== 'history') throw new Error(JSON.stringify(history))
      const replies = history.items.filter((item) => item.role === 'assistant')
      expect(sumNativeUsage(replies)).toEqual({ inputTokens: 6, outputTokens: 4, totalTokens: 10 })
      expect(replies.every((item) => item.cost?.status === 'unavailable')).toBe(true)
    }
  )

  it.each([true, false])(
    'drains automatic siblings around a public approval (both reads first: %s)',
    async (readsFirst) => {
      setModel(
        {
          tools: [
            { tool: 'list_workflows', toolCallId: 'read-one', args: { workspaceId: 'workspace' } },
            ...(readsFirst
              ? []
              : [
                  {
                    tool: 'rename_workflow',
                    toolCallId: 'approve',
                    args: { entityId: 'workflow', name: 'Reviewed' },
                  },
                ]),
            {
              tool: 'list_workflows',
              toolCallId: 'read-two',
              args: { workspaceId: 'second-workspace' },
            },
            ...(readsFirst
              ? [
                  {
                    tool: 'rename_workflow',
                    toolCallId: 'approve',
                    args: { entityId: 'workflow', name: 'Reviewed' },
                  },
                ]
              : []),
          ],
        },
        { text: 'Completed both reads.' }
      )
      m.route.mockResolvedValue({ entityKind: 'workflow', entities: [], count: 0 })
      const initial = suspended((await message({ accessLevel: 'limited' })).result)
      expect(initial.pending.map((call) => [call.target.toolCallId, call.stage])).toEqual([
        ['approve', 'approval'],
      ])
      expect(m.route).toHaveBeenCalledTimes(readsFirst ? 2 : 1)
      expect(m.contacts).toHaveLength(1)
      restart()
      const next = await command({ command: 'tool.decline', target: initial.pending[0].target })
      expect(next.result).toMatchObject({ status: 'success', text: 'Completed both reads.' })
      expect(m.contacts).toHaveLength(2)
      expect(m.accept).toHaveBeenCalledTimes(2)
      expect(m.route).toHaveBeenCalledTimes(2)
    }
  )

  it('continues after the search tool finds no configured service credentials', async () => {
    const services = await import('@/lib/system-services/runtime')
    const exa = vi
      .spyOn(services, 'resolveExaServiceConfig')
      .mockResolvedValueOnce({ apiKey: null })
    const serper = vi
      .spyOn(services, 'resolveSerperServiceConfig')
      .mockResolvedValueOnce({ apiKey: null })
    try {
      const { searchOnlineServerTool } = await import(
        '@/lib/copilot/tools/server/other/search-online'
      )
      m.route.mockImplementationOnce((_name, args, context) =>
        searchOnlineServerTool.execute(args, context)
      )
      setModel(
        { tool: 'search_online', args: { query: 'Studio documentation' } },
        { text: 'Search is unavailable.' }
      )
      expect((await message({ accessLevel: 'full' })).result).toMatchObject({
        status: 'success',
        text: 'Search is unavailable.',
      })
      expect(JSON.stringify(m.contacts[1])).toContain('Server tool execution failed')
      expect(m.contacts).toHaveLength(2)
      expect(m.accept).toHaveBeenCalledTimes(2)
      expect(m.fetch).not.toHaveBeenCalled()
      expect(await threadClaims()).toHaveLength(0)
    } finally {
      exa.mockRestore()
      serper.mockRestore()
    }
  }, 30_000)

  it('identifies a personal conversation without inventing a selected workspace', async () => {
    setModel({ text: 'Select a workspace to list its workflows.' })
    const { result } = await message({ scope: { ...scope, workspaceId: null } })
    expect(result.status).toBe('success')
    expectWorkspaceScope(m.contacts[0], null)
    expect(JSON.stringify(m.contacts[0])).toContain('select a workspace')
    expect(m.route).not.toHaveBeenCalled()
  })

  it('can run fifty Studio tools and settle each step through the native final answer', async () => {
    setModel(
      ...Array.from({ length: 50 }, (_, index) => ({
        tool: 'list_workflows',
        args: { workspaceId: 'workspace' },
        toolCallId: `answer-call-${index}`,
      })),
      { text: 'No workflows are available.' }
    )
    m.route.mockResolvedValue({ entityKind: 'workflow', entities: [], count: 0 })
    const { result } = await message({ accessLevel: 'full' })
    expect(result).toMatchObject({
      status: 'success',
      text: 'No workflows are available.',
      usage: { inputTokens: 153, outputTokens: 102, totalTokens: 255 },
    })
    expect(m.contacts).toHaveLength(51)
    expect(m.contacts.at(-1)).toMatchObject({ toolChoice: { type: 'auto' } })
    expect(m.route).toHaveBeenCalledTimes(50)
    expect(m.accept).toHaveBeenCalledTimes(51)
    expect(await threadClaims()).toHaveLength(0)
  }, 30_000)

  it('does not accept earlier tool commentary as an answer when the final response is blank', async () => {
    setModel(
      { tool: 'list_workflows', args: { workspaceId: 'workspace' }, text: 'Checking workflows...' },
      { text: '' }
    )
    m.route.mockResolvedValue({ entityKind: 'workflow', entities: [], count: 0 })
    const { result } = await message({ accessLevel: 'full' })
    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'GENERATION_FAILED' },
      usage: { inputTokens: 6, outputTokens: 4, totalTokens: 10 },
    })
    expect(m.accept).toHaveBeenCalledTimes(2)
    expect(await threadClaims()).toHaveLength(0)
  })

  it('gives the model current Studio context while persisting and editing only the visible input', async () => {
    setModel(
      { text: 'Initial answer' },
      { text: 'Replacement answer' },
      { text: 'Follow-up answer' }
    )
    const context = {
      kind: 'workflow',
      workflowId: 'original-workflow-unique-id',
      label: 'My workflow',
    }
    const privateContext = 'Private current Studio context'
    m.contexts.mockResolvedValueOnce([
      { type: 'workflow', tag: '@My workflow', content: privateContext },
    ])
    const { result } = await message({
      input: { content: 'Explain @My workflow', contexts: [context] },
    })
    expect(result.status).toBe('success')
    if (result.status !== 'success') throw new Error(JSON.stringify(result))
    expect(JSON.stringify(m.contacts[0])).toContain(privateContext)
    expect(JSON.stringify(m.contacts[0])).toContain('Explain @My workflow')
    const history = (
      await command({
        command: 'thread.observe',
        threadId: result.threadId,
      })
    ).result
    if (history.status !== 'history') throw new Error(JSON.stringify(history))
    expect(history.items[0].parts).toMatchObject([
      { type: 'text', text: 'Explain @My workflow' },
      { type: COPILOT_CONTEXT_PART, data: [context] },
    ])
    expect(JSON.stringify(history)).not.toContain(privateContext)
    expect(JSON.stringify(history)).not.toContain('workspaceId')
    expect(
      (
        await command({
          command: 'message',
          model: 'configured/model',
          threadId: result.threadId,
          messageId: history.items[0].id,
          input: { content: 'Edited @My workflow', contexts: [context] },
        })
      ).result.status
    ).toBe('success')
    expect(JSON.stringify(m.contacts[1])).toContain('Edited @My workflow')
    expect(JSON.stringify(m.contacts[1])).not.toContain('Initial answer')
    const edited = (await command({ command: 'thread.observe', threadId: result.threadId })).result
    if (edited.status !== 'history') throw new Error(JSON.stringify(edited))
    expect(edited.items).toHaveLength(2)
    expect(edited.items[0]).toMatchObject({
      id: history.items[0].id,
      parts: [
        { type: 'text', text: 'Edited @My workflow' },
        { type: COPILOT_CONTEXT_PART, data: [context] },
      ],
    })
    expect(edited.items[1].parts).toMatchObject([{ type: 'text', text: 'Replacement answer' }])
    restart()
    expect(
      (await message({ threadId: result.threadId, input: { content: 'Follow up' } })).result.status
    ).toBe('success')
    expect(JSON.stringify(m.contacts[2])).toContain('Edited @My workflow')
    expect(JSON.stringify(m.contacts[2])).toContain(context.workflowId)
    expect(JSON.stringify(m.contacts[2])).not.toContain(privateContext)
  })

  it.each(['limited', 'full'])(
    'persists planning tools through native execution without browser continuation in %s mode',
    async (accessLevel) => {
      const { routeExecution } = await vi.importActual<
        typeof import('@/lib/copilot/tools/server/router')
      >('@/lib/copilot/tools/server/router')
      m.route.mockImplementation(routeExecution)
      const steps = [
        { tool: 'plan', args: { todoList: [{ id: 'todo', content: 'Inspect workflow' }] } },
        { tool: 'mark_todo_in_progress', args: { id: 'todo' } },
        { tool: 'checkoff_todo', args: { id: 'todo' } },
      ]
      setModel(...steps.map((step) => ({ ...step, toolCallId: step.tool })), { text: 'Done' })
      const { result } = await message({ accessLevel })
      expect(result).toMatchObject({ status: 'success', text: 'Done' })
      if (result.status !== 'success') throw new Error(JSON.stringify(result))
      expect(m.route).toHaveBeenCalledTimes(3)
      restart()
      const { result: history } = await command({
        command: 'thread.observe',
        threadId: result.threadId,
      })
      if (history.status !== 'history') throw new Error(JSON.stringify(history))
      expect(history.pending).toEqual([])
      expect(history.items.flatMap((item) => item.parts)).toEqual(
        expect.arrayContaining(
          steps.map(({ tool, args }) =>
            expect.objectContaining({
              type: 'tool-invocation',
              toolInvocation: expect.objectContaining({
                toolName: tool,
                state: 'result',
                result: args,
              }),
            })
          )
        )
      )
    },
    15_000
  )

  it.each(['submitting', 'already observing'] as const)(
    'keeps replayed tools from an older history page out of a later streamed reply (%s)',
    async (mode) => {
      const bus = new EventEmitter()
      m.pubsub = new EventEmitterPubSub(bus)
      restart()
      const published = vi.spyOn(bus, 'emit')
      setModel(
        { tool: 'list_workflows', args: { workspaceId: scope.workspaceId } },
        { text: 'Listed' }
      )
      m.route.mockResolvedValueOnce({ entityKind: 'workflow', entities: [], count: 0 })
      const first = (await message({ accessLevel: 'full' })).result
      if (first.status !== 'success') throw new Error(JSON.stringify(first))
      const { threadId } = first
      const memory = (await m.storage.getStore('memory'))!
      await memory.saveMessages({
        messages: Array.from({ length: 40 }, (_, i) => ({
          id: `later-${i}`,
          threadId,
          ...nativeConversationIdentity(scope),
          role: i % 2 ? 'assistant' : 'user',
          createdAt: new Date(),
          content: { format: 2, parts: [{ type: 'text', text: `Later message ${i}` }] },
        })),
      })
      // Replay the original transport envelopes to new subscribers as a retained thread stream does.
      const retained = published.mock.calls.filter(([, event]) => event?.runId === first.runId)
      const subscribe = m.pubsub.subscribe.bind(m.pubsub)
      vi.spyOn(m.pubsub, 'subscribe').mockImplementation(async (topic, listener, options) => {
        await subscribe(topic, listener, options)
        for (const [source, event] of retained) {
          if (source === topic && !options?.group) await listener(event)
        }
      })

      m.startJobs = false
      setModel({ text: 'Text only' })
      const submitted = mode === 'submitting' ? await admittedMessage({ threadId }) : undefined
      const response = await executeCopilotCommand(
        { command: 'thread.observe', workspaceId: scope.workspaceId, threadId },
        scope.actorUserId
      )
      const observer = readEvents(response.body!)
      expect((await observer.next()).value).toMatchObject({
        type: 'thread.history',
        result: { hasMore: true, pending: [] },
      })
      const { runId } = submitted ?? (await admittedMessage({ threadId }))
      const running = executeJob([...m.jobs.keys()][0])
      const events: CopilotThreadEvent[] = []
      for await (const event of observer) {
        if (event.type === 'thread.status' && event.runId !== runId) continue
        events.push(event)
        if (event.type === 'thread.status') break
      }
      await running
      expect(
        events.filter((event) => event.type === 'thread.output').map((event) => event.event)
      ).toEqual([{ type: 'text.delta', text: 'Text only' }])
      expect(events[0]).toMatchObject({ type: 'thread.started', runId })
      expect(events.every((event) => 'runId' in event && event.runId === runId)).toBe(true)
      expect(events.at(-1)).toMatchObject({ type: 'thread.status', status: 'success' })
      expect(m.route).toHaveBeenCalledOnce()
      const history = await readNativeThreadHistory(scope, threadId)
      expect(
        history
          .filter((item) => item.runId === first.runId)
          .flatMap((item) => item.parts)
          .some((part) => part.type === 'tool-invocation' && part.toolInvocation.state === 'result')
      ).toBe(true)
    }
  )

  it('does not fetch a replay blob outside the authorized current job', async () => {
    const refs: Array<Extract<CopilotStreamEvent, { type: 'thread.replay' }>> = []
    for (const threadId of ['owned', 'foreign']) {
      const owner = threadId === 'owned' ? scope : { ...scope, actorUserId: 'another-actor' }
      await m.memory.createThread({
        threadId,
        ...nativeConversationIdentity(owner),
        metadata: { copilotJob: { id: 'job', runId: 'run', triggerRunId: `trigger-${threadId}` } },
      })
      refs.push(
        await saveCopilotReplay(owner, threadId, 'job', {
          type: 'thread.output',
          runId: 'run',
          event: { type: 'text.delta', text: 'Same value' },
        })
      )
    }
    expect(refs[0].hash).not.toBe(refs[1].hash)
    const blobs = (await m.storage.getStore('blobs'))!
    const get = vi.spyOn(blobs, 'get')
    vi.mocked(copilotOutput.read).mockResolvedValueOnce(
      webStreams.ReadableStream.from([refs[1]]) as Awaited<ReturnType<typeof copilotOutput.read>>
    )
    const response = await executeCopilotCommand(
      { command: 'thread.observe', threadId: 'owned', workspaceId: scope.workspaceId },
      scope.actorUserId
    )
    await expect(response.text()).rejects.toThrow('Copilot replay payload is unavailable')
    expect(get).not.toHaveBeenCalled()
  })

  it('does not publish a blob when its fenced reference write fails and deletion is unavailable', async () => {
    const threadId = crypto.randomUUID()
    await m.memory.createThread({
      threadId,
      ...nativeConversationIdentity(scope),
      metadata: { copilotJob: { id: 'job', runId: 'run' } },
    })
    const claim = await claimCopilotThread(scope, threadId, 'run', 'job')
    const blobs = (await m.storage.getStore('blobs'))!
    const put = vi.spyOn(blobs, 'put')
    const event = { type: 'thread.started', runId: 'run', messageId: 'assistant' } as const
    try {
      const first = await claim.run(() => saveCopilotReplay(scope, threadId, 'job', event))
      const remove = vi.spyOn(blobs, 'delete').mockRejectedValue(new Error('Deletion unavailable'))
      const failure = new RunFenceConflictError(claim.fence, 'updateThread')
      vi.spyOn((await m.storage.getStore('memory'))!, 'updateThread').mockRejectedValueOnce(failure)
      await expect(claim.run(() => saveCopilotReplay(scope, threadId, 'job', event))).rejects.toBe(
        failure
      )
      expect(put).toHaveBeenCalledOnce()
      expect(remove).not.toHaveBeenCalled()
      expect(await blobs.has(first.hash)).toBe(true)
      expect((await readCopilotJob(scope, threadId))?.replay).toEqual([first.hash])
    } finally {
      await claim.release()
    }
  })

  it.each(['retry', 'delete'] as const)(
    'retains replay cleanup after failed admission until %s',
    async (recovery) => {
      m.triggerState.mockResolvedValue({ mode: 'trigger' })
      setModel(
        { tool: 'search_online', args: { query: 'test' } },
        { text: 'First answer' },
        { text: 'Another answer' },
        { text: 'Next answer' }
      )
      m.route.mockResolvedValue({ results: [] })
      const first = (await message()).result
      const other = (await message()).result
      if (first.status !== 'success' || other.status !== 'success') throw new Error('Turns failed')
      const oldRefs = (await readCopilotJob(scope, first.threadId))!.replay!
      const otherRefs = (await readCopilotJob(scope, other.threadId))!.replay!
      const blobs = (await m.storage.getStore('blobs'))!
      expect(oldRefs.length).toBeGreaterThan(1)
      const remove = blobs.delete.bind(blobs)
      vi.spyOn(blobs, 'delete')
        .mockImplementationOnce(remove)
        .mockRejectedValueOnce(new Error('Deletion unavailable'))
      const requestId = crypto.randomUUID()
      expect((await message({ threadId: first.threadId, requestId })).response.ok).toBe(false)
      expect((await readCopilotJob(scope, first.threadId))?.replay).toEqual(oldRefs)
      expect((await blobs.getMany(oldRefs)).size).toBe(oldRefs.length)
      if (recovery === 'retry')
        expect((await message({ threadId: first.threadId, requestId })).result.status).toBe(
          'success'
        )
      const nextRefs = (await readCopilotJob(scope, first.threadId))!.replay!
      expect((await blobs.getMany(nextRefs)).size).toBe(nextRefs.length)
      expect(
        (await command({ command: 'thread.delete', threadId: first.threadId })).result
      ).toMatchObject({ status: 'updated', operation: 'thread.delete' })
      expect((await blobs.getMany(oldRefs)).size).toBe(0)
      expect((await blobs.getMany(nextRefs)).size).toBe(0)
      expect((await blobs.getMany(otherRefs)).size).toBe(otherRefs.length)
      expect((await readNativeThreadHistory(scope, other.threadId)).length).toBeGreaterThan(0)
    }
  )

  it.each(['arguments', 'doc', 'sheet'] as const)(
    'delivers large %s payloads live, with independent blob writes and small lifecycle metadata',
    async (type) => {
      m.triggerState.mockResolvedValue({ mode: 'trigger' })
      const largeArgs = type === 'arguments'
      const contents = Array.from(
        { length: largeArgs ? 1 : 3 },
        (_, i) => `${i}: ${'x'.repeat(1_048_576 - 3)}`
      )
      const calls: MockToolCall[] = contents.map((content, i) =>
        largeArgs
          ? {
              tool: 'make_api_request',
              toolCallId: `payload-${i}`,
              args: { url: 'https://example.com', method: 'POST', body: content },
            }
          : {
              tool: 'read_gdrive_file',
              toolCallId: `payload-${i}`,
              args: {
                workspaceId: scope.workspaceId,
                credentialId: 'credential',
                fileId: String(i),
                type,
              },
            }
      )
      const results = contents.map((content) =>
        largeArgs
          ? { status: 200, data: 'Accepted' }
          : type === 'doc'
            ? { type, content }
            : { type, rows: [[content]] }
      )
      const finish = deferred()
      setModel(
        { tools: calls },
        {
          text: (async function* () {
            await finish.promise
            yield 'Complete answer'
          })(),
        }
      )
      m.route.mockImplementation(async (_name, args) => {
        if (largeArgs) await finish.promise
        return results[largeArgs ? 0 : Number(args.fileId)]
      })
      const blobs = (await m.storage.getStore('blobs'))!
      const put = vi.spyOn(blobs, 'put')
      const memory = (await m.storage.getStore('memory'))!
      const update = memory.updateThread.bind(memory)
      const metadataBytes: number[] = []
      vi.spyOn(memory, 'updateThread').mockImplementation(async (value) => {
        if (value.metadata) metadataBytes.push(Buffer.byteLength(JSON.stringify(value.metadata)))
        return update(value)
      })
      const threadId = crypto.randomUUID()
      await m.memory.createThread({ threadId, ...nativeConversationIdentity(scope) })
      const { browser } = mockBrowser(threadId)
      browser.setState({ accessLevel: 'full' })
      const sending = browser.getState().sendMessage('Deliver the complete payload')
      try {
        await vi.waitFor(() => {
          const received = Object.values(browser.getState().toolCallsById)
          expect(received).toHaveLength(calls.length)
          if (largeArgs) expect(received[0].params).toEqual(calls[0].args)
          else expect(received.map((call) => call.result)).toEqual(results)
        })
        expect(browser.getState()).toMatchObject({ isSendingMessage: true, error: null })
        expect((await readCopilotJob(scope, threadId))?.status).toBeUndefined()
        await vi.waitFor(() => expect(m.route).toHaveBeenCalledTimes(calls.length))
        calls.forEach((call, i) =>
          expect(m.route).toHaveBeenNthCalledWith(i + 1, call.tool, call.args, expect.anything())
        )
        finish.resolve()
        expect(await sending).toBe(true)
        expect(browser.getState()).toMatchObject({
          error: null,
          isSendingMessage: false,
          messages: expect.arrayContaining([
            expect.objectContaining({ role: 'assistant', content: 'Complete answer' }),
          ]),
        })
        const job = (await readCopilotJob(scope, threadId))!
        const frames = triggerFrames.get(job.triggerRunId!)!
        expect(frames.filter((frame) => frame.type === 'thread.replay')).toEqual(
          job.replay!.map((hash) => ({ type: 'thread.replay', jobId: job.id, hash }))
        )
        expect(frames.every((frame) => Buffer.byteLength(JSON.stringify(frame)) < 1_047_552)).toBe(
          true
        )
        expect(put).toHaveBeenCalledTimes(1 + 2 * calls.length)
        const payloads = put.mock.calls.map(([entry]) => entry.content)
        const history = JSON.stringify(await readNativeThreadHistory(scope, threadId))
        for (const content of contents) {
          expect(payloads.filter((payload) => payload.includes(content))).toHaveLength(1)
          expect(history).toContain(content)
          expect(JSON.stringify(m.contacts.at(-1))).toContain(content)
        }
        expect(put.mock.calls.reduce((total, [entry]) => total + entry.size, 0)).toBeLessThan(
          contents.length * 1_048_576 + 8192
        )
        expect(Math.max(...metadataBytes)).toBeLessThan(4096)
        const get = vi.spyOn(blobs, 'get')
        expect(
          Buffer.byteLength(JSON.stringify(await readCopilotJob(scope, threadId)))
        ).toBeLessThan(4096)
        const threads = await memory.listThreads({
          filter: nativeConversationIdentity(scope),
          perPage: false,
        })
        expect(Buffer.byteLength(JSON.stringify(threads))).toBeLessThan(4096)
        expect(get).not.toHaveBeenCalled()
      } finally {
        finish.resolve()
        await sending
      }
    }
  )

  it('streams queued server-tool continuation through Trigger observation', async () => {
    m.triggerState.mockResolvedValue({ mode: 'trigger' })
    setModel(
      { tool: 'list_workflows', args: { workspaceId: 'workspace' } },
      { text: 'Known workflows' }
    )
    const executing = deferred()
    const finish = deferred()
    m.route.mockImplementationOnce(async () => {
      executing.resolve()
      await finish.promise
      return { entityKind: 'workflow', entities: [], count: 0 }
    })
    const response = await executeCopilotCommand(
      {
        workspaceId: scope.workspaceId,
        command: 'message',
        requestId: crypto.randomUUID(),
        model: 'configured/model',
        input: { content: 'List workflows' },
        accessLevel: 'full',
      },
      scope.actorUserId
    )
    expect(response.status).toBe(202)
    const accepted = await response.json()
    await executing.promise
    const attempted = await executeCopilotCommand(
      {
        command: 'tool.execute',
        workspaceId: scope.workspaceId,
        requestId: crypto.randomUUID(),
        action: 'readback',
        target: {
          threadId: accepted.threadId,
          runId: accepted.runId,
          ...nativeConversationIdentity(scope),
          toolCallId: 'original-tool-call',
          toolName: 'list_workflows',
        },
      },
      scope.actorUserId
    )
    expect(attempted.status).toBe(409)
    const observation = await executeCopilotCommand(
      { command: 'thread.observe', workspaceId: scope.workspaceId, threadId: accepted.threadId },
      scope.actorUserId
    )
    const events: CopilotThreadEvent[] = []
    try {
      for await (const event of readEvents(observation.body!)) {
        events.push(event)
        if (event.type === 'thread.history') {
          expect(event.result.pending).toEqual([])
          expect(JSON.stringify(event.result.items)).not.toContain('studioDispatch')
          finish.resolve()
        }
        if (event.type === 'thread.status') break
      }
    } finally {
      finish.resolve()
    }
    expect(events[0]).toMatchObject({ type: 'thread.history', activeRunId: accepted.runId })
    const output = events.flatMap((event) => (event.type === 'thread.output' ? [event.event] : []))
    expect(
      output.flatMap((event) => (event.type === 'text.delta' ? [event.text] : [])).join('')
    ).toBe('Known workflows')
    expect(output.filter((event) => event.type === 'tool.result')).toHaveLength(1)
    const baseline = events.filter((event) => event.type === 'thread.history').at(-1)!
    expect(baseline.result.items.filter((item) => item.role === 'assistant')).toEqual([])
    expect(output.find((event) => event.type === 'tool.result')).toMatchObject({
      type: 'tool.result',
      toolName: 'list_workflows',
      result: { entityKind: 'workflow', entities: [], count: 0 },
    })
    expect(events.at(-1)).toMatchObject({ type: 'thread.status', status: 'success' })
    expect(JSON.stringify(events)).not.toContain('admin-key')
    expect(m.fetch).not.toHaveBeenCalled()
    expect(m.contacts).toHaveLength(2)
    expect(m.accept).toHaveBeenCalledTimes(2)
  })

  it('keeps the native result pending when the accepted readback finds a resumed checkpoint', async () => {
    const workflowId = workflowCall.args.entityId
    setModel(workflowCall, { text: 'Received the final cancellation' })
    const toolContext = {
      contextEntityKind: 'workflow',
      contextEntityId: workflowId,
      workspaceId: 'business',
    }
    const initial = suspended((await message({ accessLevel: 'full', toolContext })).result)
    const target = initial.pending[0].target
    const executionId = nativeToolCallId(target)
    const handle = { workflowId, executionId, taskId: executionId }
    const request = {
      command: 'tool.execute',
      action: 'readback',
      target,
      requestId: crypto.randomUUID(),
    }
    m.startJobs = false
    expect((await command(request)).response.status).toBe(202)
    expect(m.executionLog).not.toHaveBeenCalled()
    m.executionLog.mockRejectedValueOnce(new ObserveWorkflowExecution(handle))
    await executeJob([...m.jobs.keys()][0])
    restart()
    const { result: history } = await command({
      command: 'thread.observe',
      threadId: initial.threadId,
    })
    if (history.status !== 'history') throw new Error('Missing persisted history')
    expect(history).toMatchObject({
      pending: initial.pending,
      workflowObservation: {
        requestId: request.requestId,
        nextRequestId: expect.any(String),
        target,
        handle,
      },
    })
    expect(m.contacts).toHaveLength(1)
    expect(m.accept).toHaveBeenCalledTimes(1)
    m.executionLog.mockResolvedValue({
      executionId,
      level: 'error',
      startedAt: new Date(),
      endedAt: new Date(),
      totalDurationMs: 1,
      executionData: { errorMessage: 'Workflow execution was cancelled' },
    })
    m.startJobs = true
    const final = { ...request, requestId: history.workflowObservation!.nextRequestId }
    expect((await command(final)).result.status).toBe('success')
    expect(JSON.stringify(m.contacts[1])).toContain('Workflow execution was cancelled')
    expect((await command(final)).result.status).toBe('success')
    expect(m.contacts).toHaveLength(2)
    expect(await pending(initial.threadId)).toEqual([])
  })

  it.each([false, true])(
    'cancels the attested queue task while Studio drains a resumed readback (released lease: %s)',
    async (releaseLease) => {
      const workflowId = workflowCall.args.entityId
      const workspaceId = 'business-workspace'
      const toolContext = {
        contextEntityKind: 'workflow',
        contextEntityId: workflowId,
        workspaceId,
      }
      setModel(workflowCall)
      const { threadId, runId, pending } = suspended(
        (await message({ accessLevel: 'full', toolContext })).result
      )
      const { target } = pending[0]
      const executionId = nativeToolCallId(target)
      await db.transaction((tx) =>
        claimCopilotWorkflowAdmission({ scope, threadId, runId }, target.toolCallId, tx)
      )
      const entered = deferred()
      const finish = deferred()
      const child = deferred()
      m.executionLog.mockImplementationOnce(async () => {
        entered.resolve()
        await finish.promise
        return {
          executionId,
          level: 'error',
          startedAt: new Date(),
          endedAt: new Date(),
          totalDurationMs: 1,
          executionData: { errorMessage: 'Workflow execution was cancelled' },
        }
      })
      m.cancelWorkflow.mockResolvedValue({ status: 'finished', pendingExecutionId: executionId })
      m.drainWorkflow.mockImplementationOnce(() => child.promise)
      const workflows = (await m.storage.getStore('workflows'))!
      const reading = command({ command: 'tool.execute', action: 'readback', target })
      await entered.promise
      const owner = await readCopilotThreadOwnership(scope, threadId)
      if (releaseLease) {
        const { runId, ownerId, generation } = owner!
        expect(await workflows.releaseRunOwnership({ runId, ownerId, generation })).toBe(true)
      }
      const settled = vi.fn()
      const stopping = command({ command: 'cancel', threadId, runId }).finally(settled)
      try {
        await vi.waitFor(async () => {
          expect(await isCopilotRunCancelled(runId)).toBe(true)
          expect(m.cancelWorkflow).toHaveBeenCalledExactlyOnceWith({
            pendingExecutionId: executionId,
            userId: scope.actorUserId,
            workflowId,
            workspaceId,
          })
        })
        expect((await message({ threadId })).result.status).toBe('refused')
        expect(await readCopilotThreadOwnership(scope, threadId)).toMatchObject({
          ownerId: runId,
          generation: owner!.generation,
          live: !releaseLease,
        })
        expect(await workflows.getWorkflowRunById({ runId })).not.toBeNull()
        expect(settled).not.toHaveBeenCalled()
        finish.resolve()
        expect((await reading).result.status).toBe('aborted')
        expect(m.contacts).toHaveLength(1)
        expect((await message({ threadId })).result.status).toBe('refused')
        expect(await workflows.getWorkflowRunById({ runId })).not.toBeNull()
        expect(settled).not.toHaveBeenCalled()
      } finally {
        finish.resolve()
        child.resolve()
        await Promise.all([reading, stopping])
      }
      expect((await stopping).result).toEqual({ status: 'cancel_requested', runId })
      expect(await workflows.getWorkflowRunById({ runId })).toBeNull()
      expect(await readCopilotThreadRun(scope, threadId)).toBeUndefined()
      expect(m.cancelWorkflow).toHaveBeenCalledOnce()
      expect(m.contacts).toHaveLength(1)
    }
  )

  it.each(['cancelling', 'finished'])(
    'waits for an admitted workflow and child to retire after a %s queue response',
    async (status) => {
      const workflowId = workflowCall.args.entityId
      const workspaceId = 'business-workspace'
      setModel(workflowCall, { text: 'Ready again' })
      const toolContext = {
        contextEntityKind: 'workflow',
        contextEntityId: workflowId,
        workspaceId,
      }
      const initial = suspended((await message({ accessLevel: 'full', toolContext })).result)
      const { target } = initial.pending[0]
      const { threadId, runId, toolCallId } = target
      await db.transaction((tx) =>
        claimCopilotWorkflowAdmission({ scope, threadId, runId }, toolCallId, tx)
      )
      const executionId = nativeToolCallId(target)
      m.executionLog.mockRejectedValueOnce(
        new ObserveWorkflowExecution({ workflowId, executionId, taskId: executionId })
      )
      const reading = suspended(
        (await command({ command: 'tool.execute', action: 'readback', target })).result
      )
      expect(reading.pending).toEqual(initial.pending)
      expect(m.contacts).toHaveLength(1)
      const cancel = { command: 'cancel', threadId, runId }
      restart()
      const foreign = await command({ ...cancel, scope: { ...scope, actorUserId: 'other' } })
      expect(foreign.response.ok).toBe(false)
      expect(m.cancelWorkflow).not.toHaveBeenCalled()
      m.cancelWorkflow.mockResolvedValueOnce({ status: 'not_found' })
      expect((await command(cancel)).response.ok).toBe(false)
      expect(await pending(threadId)).toEqual(initial.pending)
      expect(await isCopilotRunCancelled(runId)).toBe(false)
      const task = {
        pendingExecutionId: executionId,
        userId: scope.actorUserId,
        workflowId,
        workspaceId,
      }
      const queueResult = { status, pendingExecutionId: executionId }
      m.cancelWorkflow.mockResolvedValue(queueResult)
      const deadline = new AbortController()
      const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal)
      const firstCheck = deferred()
      m.drainWorkflow.mockImplementationOnce(async (_task, _result, signal: AbortSignal) => {
        await firstCheck.promise
        signal.throwIfAborted()
      })
      const expiring = command(cancel)
      try {
        await vi.waitFor(async () => expect(await isCopilotRunCancelled(runId)).toBe(true))
        expect(m.cancelWorkflow).toHaveBeenCalledTimes(2)
        deadline.abort(new DOMException('Timed out', 'TimeoutError'))
      } finally {
        firstCheck.resolve()
        timeout.mockRestore()
      }
      expect((await expiring).response.status).toBe(503)
      restart()
      expect(await isCopilotRunCancelled(runId)).toBe(true)
      expect(await readCopilotThreadRun(scope, threadId)).toBe(runId)
      expect(await pending(threadId)).toEqual(initial.pending)
      expect((await message({ threadId })).result.status).toBe('refused')
      const parent = deferred()
      const child = deferred()
      m.drainWorkflow.mockImplementationOnce(async () => {
        await parent.promise
        await child.promise
      })
      const acknowledged = vi.fn()
      const stopping = command(cancel).finally(acknowledged)
      try {
        await vi.waitFor(() => expect(m.drainWorkflow).toHaveBeenCalledTimes(2))
        expect(m.cancelWorkflow).toHaveBeenLastCalledWith(task)
        expect(m.drainWorkflow).toHaveBeenLastCalledWith(task, queueResult, expect.any(AbortSignal))
        expect(acknowledged).not.toHaveBeenCalled()
        expect(await pending(threadId)).toEqual(initial.pending)
        const readback = await command({ command: 'tool.execute', action: 'readback', target })
        expect(readback.response.status).toBe(409)
        expect(m.contacts).toHaveLength(1)
        parent.resolve()
        expect(await pending(threadId)).toEqual(initial.pending)
        expect((await message({ threadId })).result.status).toBe('refused')
        expect(acknowledged).not.toHaveBeenCalled()
      } finally {
        parent.resolve()
        child.resolve()
      }
      expect((await stopping).result).toEqual({ status: 'cancel_requested', runId })
      expect(acknowledged).toHaveBeenCalledOnce()
      expect(await pending(threadId)).toEqual([])
      expect((await message({ threadId })).result).toMatchObject({ text: 'Ready again' })
      expect(m.contacts).toHaveLength(2)
    }
  )

  it('retries Stop after a completed workflow and a later Studio tool drains', async () => {
    setModel(
      workflowCall,
      {
        tool: 'list_workflows',
        toolCallId: 'later-list',
        args: { workspaceId: scope.workspaceId },
      },
      { text: 'Ready again' }
    )
    const { threadId, runId, pending } = suspended((await message({ accessLevel: 'full' })).result)
    const { target } = pending[0]
    await db.transaction((tx) =>
      claimCopilotWorkflowAdmission({ scope, threadId, runId }, target.toolCallId, tx)
    )
    m.executionLog.mockResolvedValueOnce({
      executionId: nativeToolCallId(target),
      level: 'info',
      startedAt: new Date(),
      endedAt: new Date(),
      totalDurationMs: 1,
      executionData: { finalOutput: { done: true } },
    })
    const effect = deferred()
    m.route.mockImplementationOnce(async () => {
      await effect.promise
      return { entityKind: 'workflow', entities: [], count: 0 }
    })
    const reading = command({ command: 'tool.execute', action: 'readback', target })
    const stop = { command: 'cancel', threadId, runId }
    const deadline = new AbortController()
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    try {
      await vi.waitFor(() => expect(m.route).toHaveBeenCalledOnce())
      timeout.mockReturnValueOnce(deadline.signal)
      const stopping = command(stop)
      await vi.waitFor(async () => expect(await readCopilotCancellation(runId)).toBe('draining'))
      deadline.abort(new DOMException('Timed out', 'TimeoutError'))
      expect((await stopping).response.status).toBe(503)
      expect((await message({ threadId })).result.status).toBe('refused')
    } finally {
      timeout.mockRestore()
      effect.resolve()
      await reading
    }
    restart()
    expect((await command(stop)).result).toEqual({ status: 'cancel_requested', runId })
    expect(await readCopilotCancellation(runId)).toBe('settled')
    expect(m.cancelWorkflow).not.toHaveBeenCalled()
    expect((await message({ threadId })).result).toMatchObject({ text: 'Ready again' })
  })

  it('retries native Stop for a never-admitted workflow after restart without replay', async () => {
    setModel(workflowCall)
    const initial = suspended((await message({ accessLevel: 'full' })).result)
    const target = initial.pending[0].target
    const run = { scope, runId: target.runId, threadId: target.threadId }
    const stop = { command: 'cancel', threadId: run.threadId, runId: run.runId }
    m.cancelInsert.mockRejectedValueOnce(new Error('Native cancellation interrupted'))
    expect((await command(stop)).response.status).toBe(503)
    expect(await isCopilotRunCancelled(run.runId)).toBe(false)
    restart()
    expect(await pending(run.threadId)).toEqual(initial.pending)
    expect((await command(stop)).result).toEqual({ status: 'cancel_requested', runId: run.runId })
    expect(await pending(run.threadId)).toEqual([])
    await expect(
      db.transaction((tx) => claimCopilotWorkflowAdmission(run, target.toolCallId, tx))
    ).rejects.toMatchObject({ status: 409 })
    expect(m.cancelWorkflow).not.toHaveBeenCalled()
    expect(m.contacts).toHaveLength(1)
  })

  it('rechecks a newly reported sibling admitted while Stop drains the first workflow', async () => {
    setModel(workflowCall)
    const initial = suspended((await message({ accessLevel: 'full' })).result)
    const run = { scope, runId: initial.runId, threadId: initial.threadId }
    const first = initial.pending[0].target
    const second = { ...first, toolCallId: 'late-workflow-sibling' }
    const list = m.agent.listSuspendedRuns.bind(m.agent)
    let siblingVisible = false
    // Control when discovery exposes a sibling with the same scoped arguments as the real suspension.
    const discovery = vi.spyOn(m.agent, 'listSuspendedRuns').mockImplementation(async (options) => {
      const found = await list(options)
      const suspended = found.runs.find((item) => item.runId === run.runId)
      if (siblingVisible && suspended?.toolCalls[0])
        suspended.toolCalls = [
          ...suspended.toolCalls,
          { ...suspended.toolCalls[0], toolCallId: second.toolCallId },
        ]
      return found
    })
    await db.transaction((tx) => claimCopilotWorkflowAdmission(run, first.toolCallId, tx))
    m.cancelWorkflow.mockResolvedValue({ status: 'finished' }).mockImplementationOnce(async () => {
      siblingVisible = true
      await db.transaction((tx) => claimCopilotWorkflowAdmission(run, second.toolCallId, tx))
      return { status: 'cancelling' }
    })
    try {
      const { result } = await stopRun(run)
      expect(result).toEqual({ status: 'cancel_requested', runId: run.runId })
    } finally {
      discovery.mockRestore()
    }
    expect(m.cancelWorkflow.mock.calls.map(([request]) => request.pendingExecutionId)).toEqual([
      nativeToolCallId(first),
      nativeToolCallId(second),
    ])
    expect(m.contacts).toHaveLength(1)
  })

  it('orders Stop against admission when a live worker first suspends during cancellation', async () => {
    const generating = deferred()
    const suspend = deferred()
    setModel({
      ...workflowCall,
      text: (async function* () {
        generating.resolve()
        await suspend.promise
        yield 'Running the workflow'
      })(),
    })
    const writing = deferred()
    const commit = deferred()
    m.cancelInsert.mockImplementationOnce(async () => {
      writing.resolve()
      await commit.promise
    })
    const response = message({ accessLevel: 'full' })
    await generating.promise
    const [runId] = m.jobs.keys()
    const run = { scope, threadId: runId, runId }
    const stopping = stopRun(run)
    try {
      await writing.promise
      expect((await m.agent.listSuspendedRuns({ threadId: run.threadId })).runs).toEqual([])
      suspend.resolve()
      const initial = suspended((await response).result)
      const [call] = initial.pending
      expect(call.target.toolName).toBe('run_workflow')
      let admitted = false
      const admission = db.transaction(async (tx) => {
        await claimCopilotWorkflowAdmission(run, call.target.toolCallId, tx)
        admitted = true
      })
      const refused = expect(admission).rejects.toMatchObject({ status: 409 })
      commit.resolve()
      await refused
      expect((await stopping).result).toEqual({ status: 'cancel_requested', runId: run.runId })
      expect(admitted).toBe(false)
      expect(m.cancelWorkflow).not.toHaveBeenCalled()
      expect(await pending(run.threadId)).toEqual([])
    } finally {
      suspend.resolve()
      commit.resolve()
      await stopping
    }
  })
  it.each(['info', 'error'])(
    'resumes a retained %s workflow result after deletion without live-workflow admission',
    async (level) => {
      const workflowId = 'deleted-workflow'
      setModel(
        { tool: 'run_workflow', args: { entityId: workflowId, triggerBlockId: 'trigger' } },
        { text: 'Recovered execution result' }
      )
      const toolContext = {
        contextEntityKind: 'workflow',
        contextEntityId: workflowId,
        workspaceId: 'execution-workspace',
      }
      const initial = suspended((await message({ toolContext, accessLevel: 'full' })).result)
      const target = initial.pending[0].target
      const output = { retained: 'Original workflow output' }
      m.executionLog.mockResolvedValue({
        id: 'retained-log',
        executionId: nativeToolCallId(target),
        workflowId: null,
        workflowSummary: { id: workflowId },
        workspaceId: toolContext.workspaceId,
        level,
        startedAt: new Date('2026-01-01T00:00:00Z'),
        endedAt: new Date('2026-01-01T00:00:01Z'),
        totalDurationMs: 1000,
        executionData: {
          environment: { userId: scope.actorUserId, workspaceId: toolContext.workspaceId },
          finalOutput: output,
          ...(level === 'error' ? { errorMessage: 'Workflow failed' } : {}),
        },
      })
      m.business.mockClear().mockImplementation(async (_scope, _pending, result) => {
        if (result === undefined) throw new NativeTargetError('Workflow no longer exists', 403)
      })
      restart()
      const { result } = await command({
        command: 'tool.execute',
        target,
        action: 'readback',
      })
      expect(result).toMatchObject({ status: 'success', text: 'Recovered execution result' })
      expect(m.business).not.toHaveBeenCalled()
      expect(m.executionLog).toHaveBeenCalledExactlyOnceWith(
        scope,
        expect.objectContaining({ target }),
        expect.objectContaining({ userId: scope.actorUserId })
      )
      expect(JSON.stringify(m.contacts[1])).toContain(output.retained)
      for (const calls of [m.admit.mock.calls, m.accept.mock.calls]) {
        expect(calls).toHaveLength(2)
        for (const [usageScope] of calls) {
          expect(usageScope.workspaceId).toBe(scope.workspaceId)
          expect(usageScope.workflowId).toBeUndefined()
        }
      }
      expect(m.route).not.toHaveBeenCalled()
      expect(await pending(initial.threadId)).toEqual([])
    }
  )

  it.each([undefined, 'drive-workspace'])(
    'keeps the authorized Drive workspace in a personal conversation continuation (selection: %s)',
    async (selectedWorkspace) => {
      const personal = { ...scope, workspaceId: null }
      const workspaceId = 'drive-workspace'
      const credentialId = 'drive-credential'
      m.credential.mockResolvedValue({ credentialId, workspaceId, providerId: 'google-drive' })
      setModel(
        { tool: 'gdrive_request_access', args: {} },
        { tool: 'list_gdrive_files', args: { workspaceId, credentialId } },
        { text: 'Drive files are available' }
      )
      m.route.mockResolvedValue({ files: [] })
      const initial = suspended((await message({ scope: personal, accessLevel: 'full' })).result)
      expect(initial.pending[0]).toMatchObject({
        stage: 'result',
        target: { toolName: 'gdrive_request_access' },
      })
      restart()
      const { result } = await command({
        scope: personal,
        command: 'tool.execute',
        target: initial.pending[0].target,
        action: 'readback',
        ...(selectedWorkspace ? { context: { workspaceId: selectedWorkspace } } : {}),
        readback: { credentialId },
      })
      expect(result).toMatchObject({ status: 'success', text: 'Drive files are available' })
      expect(m.credential).toHaveBeenCalledWith(personal, credentialId, selectedWorkspace)
      expect(JSON.stringify(m.contacts[1])).toContain(credentialId)
      expect(JSON.stringify(m.contacts[1])).toContain(workspaceId)
      expect(m.route).toHaveBeenCalledWith(
        'list_gdrive_files',
        expect.objectContaining({ workspaceId, credentialId }),
        expect.objectContaining({ workspaceId, userId: scope.actorUserId })
      )
      expect(m.admit.mock.calls.every(([usageScope]) => usageScope.workspaceId === undefined)).toBe(
        true
      )
      expect(
        m.accept.mock.calls.every(([usageScope]) => usageScope.workspaceId === undefined)
      ).toBe(true)
      const memory = await m.storage.getStore('memory')
      expect((await memory!.getThreadById({ threadId: initial.threadId }))?.resourceId).toBe(
        nativeConversationIdentity(personal).resourceId
      )
    }
  )

  it.each(['missing', 'assistant', 'image', 'context', 'tool-history', 'billing'])(
    'refuses an unsafe edited submission without changing native history (%s)',
    async (kind) => {
      setModel(
        ...(kind === 'tool-history'
          ? [{ tool: 'list_workflows', args: { workspaceId: 'workspace' } }]
          : []),
        { text: 'Original answer' }
      )
      m.route.mockResolvedValue({ entityKind: 'workflow', entities: [], count: 0 })
      const initial = (await message({ accessLevel: 'full' })).result
      if (initial.status !== 'success') throw new Error(JSON.stringify(initial))
      const store = (await m.storage.getStore('memory'))!
      const lookup = {
        threadId: initial.threadId,
        resourceId: nativeConversationIdentity(scope).resourceId,
        perPage: false as const,
        orderBy: { field: 'createdAt' as const, direction: 'ASC' as const },
      }
      const stored = await store.listMessages(lookup)
      if (kind === 'image')
        await store.saveMessages({
          messages: [
            {
              ...stored.messages[0],
              content: {
                format: 2,
                parts: [
                  { type: 'file', data: 'data:image/png;base64,aGVsbG8=', mimeType: 'image/png' },
                ],
              },
            },
          ],
        })
      const before = await store.listMessages(lookup)
      if (kind === 'billing')
        m.billingContext.mockRejectedValueOnce(new Error('Billing unavailable'))
      const contacts = m.contacts.length
      const charges = m.accept.mock.calls.length
      expect(
        (
          await message({
            threadId: initial.threadId,
            messageId:
              kind === 'missing'
                ? 'foreign-message'
                : kind === 'assistant'
                  ? stored.messages.at(-1)!.id
                  : stored.messages[0].id,
            input: {
              content: 'Edited',
              ...(kind === 'context' ? { contexts: [{ kind: 'docs', label: 'New context' }] } : {}),
            },
          })
        ).result.status
      ).toBe(kind === 'billing' ? 'failed' : 'refused')
      expect(await store.listMessages(lookup)).toEqual(before)
      expect(m.contacts).toHaveLength(contacts)
      expect(m.accept).toHaveBeenCalledTimes(charges)
      expect(await threadClaims()).toHaveLength(0)
    }
  )

  it.each(['tool.approve', 'tool.decline', 'tool.result'] as const)(
    'waits for the %s worker and identifies its first resumed tool result',
    async (continuation) => {
      m.triggerState.mockResolvedValue({ mode: 'trigger' })
      setModel(
        continuation === 'tool.result'
          ? { tool: 'sleep', args: { seconds: 1 } }
          : { tool: 'rename_workflow', args: { entityId: 'workflow', name: 'Changed' } },
        { text: 'Continued answer' }
      )
      const initial = suspended((await message({ accessLevel: 'limited' })).result)
      const resume = vi.spyOn(m.agent, 'resumeStream')
      const decline = vi.spyOn(m.agent, 'declineToolCall')
      m.startJobs = false
      m.route.mockResolvedValue({
        success: true,
        entityKind: 'workflow',
        entityId: 'workflow',
        entityName: 'Changed',
        workspaceId: scope.workspaceId,
      })
      const { result: accepted } = await command({
        command: continuation,
        target: initial.pending[0].target,
        ...(continuation === 'tool.result'
          ? { assertion: { kind: 'timer.completed', data: { success: true, seconds: 1 } } }
          : {}),
      })
      expect(accepted).toMatchObject({ status: 'accepted', runId: initial.runId })
      const [job] = m.jobs.values()
      const cancellation = new AbortController()
      const observation = await executeCopilotCommand(
        { command: 'thread.observe', workspaceId: scope.workspaceId, threadId: initial.threadId },
        scope.actorUserId,
        cancellation.signal
      )
      const events: CopilotThreadEvent[] = []
      const terminal = (async () => {
        for await (const event of readEvents(observation.body!)) {
          events.push(event)
          if (event.type === 'thread.status') return event
        }
      })()
      try {
        await vi.waitFor(() =>
          expect(events[0]).toMatchObject({ type: 'thread.history', activeRunId: initial.runId })
        )
        await new Promise((resolve) => setTimeout(resolve, 600))
        expect(events.some((event) => event.type === 'thread.status')).toBe(false)
        expect(m.route).not.toHaveBeenCalled()
        await executeJob(job.id)
        const finished = await terminal
        expect(finished).toMatchObject({
          type: 'thread.status',
          status: 'success',
          runId: initial.runId,
          history: { pending: [] },
        })
        const firstOutput = events.findIndex((event) => event.type === 'thread.output')
        expect(events[firstOutput]).toMatchObject({
          event: { type: 'tool.result', toolCallId: initial.pending[0].target.toolCallId },
        })
        const output = await (continuation === 'tool.decline' ? decline : resume).mock.results.at(
          -1
        )!.value
        expect(output.messageId).toBeTruthy()
        expect(
          events
            .slice(0, firstOutput)
            .filter((event) => event.type === 'thread.started')
            .at(-1)
        ).toMatchObject({ runId: initial.runId, messageId: output.messageId })
        const current = (await readCopilotJob(scope, initial.threadId))!
        const blobs = (await m.storage.getStore('blobs'))!
        const baseline: HistoryResponse = JSON.parse((await blobs.get(current.replay![0]))!.content)
          .event.result
        expect(JSON.stringify(baseline.items)).not.toContain('Continued answer')
        expect(JSON.stringify(finished)).toContain('Continued answer')
        expect(m.route).toHaveBeenCalledTimes(continuation === 'tool.approve' ? 1 : 0)
      } finally {
        cancellation.abort()
        await terminal
      }
    }
  )

  it('recovers the original preview after restart and applies a Trigger decision once', async () => {
    m.triggerState.mockResolvedValue({ mode: 'trigger' })
    const originalCredential = 'first-synthetic-credential'
    const rotatedCredential = 'replacement-synthetic-credential'
    const reasoning = { type: 'effort', value: 'high' } as const
    const connection = { providerId: 'openai', modelId: 'gpt-5' }
    m.resolve.mockResolvedValue({ ...connection, apiKey: originalCredential })
    const args = { entityId: 'workflow', name: 'Renamed' }
    const preview = { requiresReview: true, reviewBaseStateHash: 'original-base' }
    const tokens = { inputTokens: 3, outputTokens: 2, totalTokens: 5 }
    setModel(
      { tool: 'rename_workflow', args, usage: { ...tokens, cachedInputTokens: 0 } },
      { text: 'Renamed successfully' }
    )
    m.route.mockResolvedValueOnce(preview).mockResolvedValueOnce({
      success: true,
      workspaceId: 'workspace',
      entityKind: 'workflow',
      entityId: 'workflow',
      entityName: 'Renamed',
    })
    const context = { kind: 'workflow', workflowId: 'workflow', label: 'Current workflow' }
    const privateContext = 'Current rename context'
    m.contexts.mockResolvedValueOnce([
      { type: 'workflow', tag: '@Current workflow', content: privateContext },
    ])
    const initial = suspended(
      (
        await message({
          accessLevel: 'limited',
          model: 'openai/gpt-5',
          reasoning,
          input: { content: 'Rename the workflow', contexts: [context] },
        })
      ).result
    )
    expect(initial.pending[0].stage).toBe('approval')
    const pausedHistory = (await command({ command: 'thread.observe', threadId: initial.threadId }))
      .result
    if (pausedHistory.status !== 'history') throw new Error(JSON.stringify(pausedHistory))
    const pausedReply = pausedHistory.items.find((item) => item.role === 'assistant')!
    expect(pausedReply.usage).toStrictEqual({
      ...tokens,
      cachedInputTokens: 0,
      cacheStatus: 'miss',
    })
    expect(createNativeModel).toHaveBeenLastCalledWith(
      {
        ...connection,
        apiKey: originalCredential,
      },
      reasoning.value
    )
    expect(m.route).not.toHaveBeenCalled()
    const workflows = (await m.storage.getStore('workflows'))!
    expect(JSON.stringify(m.model).includes(originalCredential)).toBe(true)
    expect(
      JSON.stringify(await workflows.getWorkflowRunById({ runId: initial.runId }))
    ).not.toContain('copilot-execution')
    expect(
      JSON.stringify(await workflows.getWorkflowRunById({ runId: initial.runId })).includes(
        originalCredential
      )
    ).toBe(false)
    m.resolve.mockResolvedValue({ ...connection, apiKey: rotatedCredential })
    restart()
    expect(await readCopilotRun(scope, initial.threadId, initial.runId)).toMatchObject({
      scope,
      model: 'openai/gpt-5',
      accessLevel: 'limited',
      reasoning,
    })
    await expect(
      readCopilotRun({ ...scope, actorUserId: 'foreign' }, initial.threadId, initial.runId)
    ).rejects.toMatchObject({ status: 403 })
    await expect(readCopilotRun(scope, 'another-thread', initial.runId)).rejects.toMatchObject({
      status: 403,
    })
    const approval = {
      command: 'tool.approve',
      requestId: crypto.randomUUID(),
      target: initial.pending[0].target,
    }
    const approved = suspended((await command(approval)).result)
    expect((await command(approval)).result).toMatchObject(approved)
    expect(m.resolve).toHaveBeenLastCalledWith('openai/gpt-5', reasoning)
    expect(createNativeModel).toHaveBeenLastCalledWith(
      { ...connection, apiKey: rotatedCredential },
      reasoning.value
    )
    expect(JSON.stringify(m.model).includes(rotatedCredential)).toBe(true)
    const resumedSnapshot = JSON.stringify(
      await workflows.getWorkflowRunById({ runId: initial.runId })
    )
    expect(
      [originalCredential, rotatedCredential].some((credential) =>
        resumedSnapshot.includes(credential)
      )
    ).toBe(false)
    expect(approved.pending[0]).toMatchObject({
      stage: 'result',
      originalArgs: args,
      preview: { requiresReview: true },
    })
    expect(approved.pending[0]).not.toHaveProperty('reviewBaseStateHash')
    expect(approved.pending[0].context).toEqual({
      contextEntityKind: 'workflow',
      contextEntityId: 'workflow',
    })
    expect(approved.pending[0].preview).not.toHaveProperty('reviewBaseStateHash')
    expect(approved.pending[0].preview).not.toHaveProperty('reviewToken')
    expect(m.route).toHaveBeenCalledOnce()
    restart()
    expect(
      (
        await command({
          command: 'tool.execute',
          target: approved.pending[0].target,
          action: 'review.accept',
          context: { contextEntityKind: 'workflow', contextEntityId: 'another-workflow' },
        })
      ).result
    ).toMatchObject({ status: 'failed', error: { code: 'FORBIDDEN' } })
    expect(m.route).toHaveBeenCalledOnce()
    const decision = {
      command: 'tool.execute',
      requestId: crypto.randomUUID(),
      target: approved.pending[0].target,
      action: 'review.accept',
    }
    expect((await command(decision)).result).toMatchObject({
      status: 'success',
      text: 'Renamed successfully',
    })
    expect(m.route).toHaveBeenCalledTimes(2)
    expectWorkspaceScope(m.contacts[1], scope.workspaceId)
    expect(createNativeModel).toHaveBeenLastCalledWith(
      { ...connection, apiKey: rotatedCredential },
      reasoning.value
    )
    expect(JSON.stringify(m.contacts[1])).toContain(privateContext)
    expect(m.route).toHaveBeenLastCalledWith(
      'rename_workflow',
      args,
      expect.objectContaining({
        accessLevel: 'full',
        acceptedReviewBaseStateHash: 'original-base',
      })
    )
    const history = (await command({ command: 'thread.observe', threadId: initial.threadId }))
      .result
    if (history.status !== 'history') throw new Error(JSON.stringify(history))
    const assistants = history.items.filter((item) => item.role === 'assistant')
    expect(assistants).toHaveLength(2)
    expect(assistants[0]).toMatchObject({ id: pausedReply.id, usage: pausedReply.usage })
    expect(assistants[1].id).not.toBe(pausedReply.id)
    expect(assistants[1].usage).toStrictEqual(tokens)
    for (const assistant of assistants) {
      expect(assistant.runId).toBe(initial.runId)
      expect(assistant.cost).toMatchObject({ currency: 'USD' })
      expect(assistant.cost?.total).toBeCloseTo(0.00002375, 12)
    }
    const contacts = m.contacts.length
    const settlements = m.accept.mock.calls.length
    expect((await command(approval)).result).toMatchObject({ status: 'success' })
    expect((await command(decision)).result).toMatchObject({ status: 'success' })
    expect(m.route).toHaveBeenCalledTimes(2)
    expect(m.contacts).toHaveLength(contacts)
    expect(m.accept).toHaveBeenCalledTimes(settlements)
  })

  it.each([undefined, { contextEntityKind: 'workflow' as const, contextEntityId: 'workflow-B' }])(
    'restores pending context from its native run and keeps it on new browser tools (%j)',
    async (toolContext) => {
      setModel(
        { tool: 'make_api_request', args: { url: 'https://example.com', method: 'GET' } },
        { tool: 'sleep', args: { seconds: 1 } },
        { text: 'Done' }
      )
      m.route.mockResolvedValueOnce({ status: 200, data: 'Read' })
      const reasoning = { type: 'effort', value: 'high' } as const
      const initial = suspended(
        (
          await message({
            toolContext,
            accessLevel: 'limited',
            model: 'google/gemini-2.5-flash',
            reasoning,
          })
        ).result
      )
      const expected = toolContext ?? { workspaceId: scope.workspaceId }
      expect(initial.pending[0]).toMatchObject({ stage: 'approval', context: expected })
      restart()
      expect(await pending(initial.threadId)).toEqual(initial.pending)
      const resumed = suspended(
        (
          await command({
            command: 'tool.approve',
            target: initial.pending[0].target,
          })
        ).result
      )
      expect(resumed.pending).toHaveLength(1)
      expect(resumed.pending[0]).toMatchObject({
        target: { threadId: initial.threadId, runId: initial.runId, toolName: 'sleep' },
        stage: 'result',
        context: expected,
      })
      restart()
      expect(await pending(initial.threadId)).toEqual(resumed.pending)
      expect(
        (
          await command({
            command: 'tool.result',
            target: resumed.pending[0].target,
            assertion: { kind: 'timer.completed', data: { success: true, seconds: 1 } },
          })
        ).result
      ).toMatchObject({ status: 'success', text: 'Done' })
      expect(m.contacts).toHaveLength(3)
      for (const [, level] of vi.mocked(createNativeModel).mock.calls)
        expect(level).toBe(reasoning.value)
    }
  )

  it.each([undefined, 'high'] as const)(
    'keeps the admitted effort for %s on cold decline',
    async (value) => {
      const reasoning = value && { type: 'effort' as const, value }
      const admitted = { type: 'effort', value: value ?? 'low' } as const
      vi.mocked(validateCopilotModel).mockResolvedValueOnce({
        model: 'google/gemini-2.5-flash',
        reasoning: admitted,
      })
      setModel(
        { tool: 'rename_workflow', args: { entityId: 'workflow', name: 'Changed' } },
        { text: 'No edit applied' }
      )
      const initial = suspended(
        (await message({ accessLevel: 'limited', model: 'google/gemini-2.5-flash', reasoning }))
          .result
      )
      restart()
      const { result } = await command({
        command: 'tool.decline',
        target: initial.pending[0].target,
        reason: 'Declined',
      })
      expect(result).toMatchObject({ status: 'success', text: 'No edit applied' })
      expect(m.route).not.toHaveBeenCalled()
      expect(m.contacts).toHaveLength(2)
      for (const [, level] of vi.mocked(createNativeModel).mock.calls)
        expect(level).toBe(admitted.value)
    }
  )

  it.each(['reject', 'stale'] as const)(
    'keeps native preview %s decisions from applying a mutation',
    async (decision) => {
      const args = { entityId: 'workflow', name: 'Renamed' }
      const preview = { requiresReview: true, reviewBaseStateHash: 'original-base' }
      setModel({ tool: 'rename_workflow', args }, { text: 'No edit applied' })
      m.route.mockResolvedValueOnce(preview)
      m.route.mockImplementationOnce(async (_name, _args, context) => {
        assertAcceptedServerToolReviewBase(context, 'changed-base')
        throw new Error('A stale edit must not reach its write')
      })
      const initial = suspended((await message({ accessLevel: 'limited' })).result)
      const approved = suspended(
        (
          await command({
            command: 'tool.approve',
            target: initial.pending[0].target,
          })
        ).result
      )
      restart()
      const result = await command({
        command: 'tool.execute',
        target: approved.pending[0].target,
        action: decision === 'reject' ? 'review.reject' : 'review.accept',
      })
      expect(result.result).toMatchObject({ status: 'success', text: 'No edit applied' })
      expect(m.route).toHaveBeenCalledTimes(decision === 'reject' ? 1 : 2)
      if (decision === 'stale')
        expect(m.route).toHaveBeenLastCalledWith(
          'rename_workflow',
          args,
          expect.objectContaining({
            accessLevel: 'full',
            acceptedReviewBaseStateHash: 'original-base',
          })
        )
      expect(await pending(initial.threadId)).toEqual([])
      const history = (
        await command({
          command: 'thread.observe',
          threadId: initial.threadId,
        })
      ).result
      expect(JSON.stringify(history)).toContain(decision === 'reject' ? 'rejected' : 'stale')
    }
  )

  it('rejects a foreign thread and revoked membership before any model admission', async () => {
    const foreignScope = { actorUserId: 'foreign-actor', workspaceId: 'workspace' }
    await m.memory.createThread({
      threadId: 'foreign-thread',
      resourceId: nativeConversationIdentity(foreignScope).resourceId,
      title: '',
      metadata: { product: 'copilot' },
    })
    setModel({ text: 'Must never contact' })
    expect((await message({ threadId: 'foreign-thread' })).result).toMatchObject({
      status: 'refused',
    })
    expect(m.admit).not.toHaveBeenCalled()
    m.access.mockResolvedValueOnce({ hasAccess: false })
    await expect(message()).rejects.toMatchObject({ status: 403 })
    expect(m.contacts).toHaveLength(0)
  })

  it.each(
    ['local', 'trigger'].flatMap((mode) =>
      [
        { command: 'tool.approve' },
        { command: 'tool.decline', reason: 'Declined' },
        { command: 'tool.execute', action: 'readback' },
        {
          command: 'tool.result',
          assertion: { kind: 'timer.completed', data: {} },
        },
      ].map((request) => ({ mode, request }))
    )
  )(
    'rejects a foreign run before $request.command admission ($mode)',
    async ({ mode, request }) => {
      const victimScope = { ...scope, actorUserId: 'victim-actor' }
      setModel({ tool: 'rename_workflow', args: { entityId: 'workflow', name: 'Changed' } })
      const victim = suspended(
        (await message({ scope: victimScope, accessLevel: 'limited' })).result
      )
      const threadId = crypto.randomUUID()
      await m.memory.createThread({ threadId, ...nativeConversationIdentity(scope) })
      const workflows = (await m.storage.getStore('workflows'))!
      const snapshot = await workflows.getWorkflowRunById({ runId: victim.runId })
      const victimThread = structuredClone(
        await m.memory.getThreadById({ threadId: victim.threadId })
      )
      const victimOwner = structuredClone(
        await readCopilotThreadOwnership(victimScope, victim.threadId)
      )
      const ownThread = structuredClone(await m.memory.getThreadById({ threadId }))
      const receipts = new Map(m.receipts)
      m.startJobs = false
      m.triggerState.mockResolvedValue({ mode })
      m.dispatch.mockClear()
      const { response } = await command({
        ...request,
        target: {
          ...victim.pending[0].target,
          threadId,
          resourceId: nativeConversationIdentity(scope).resourceId,
        },
      })
      await command({ command: 'cancel', threadId, runId: victim.runId })
      expect(await isCopilotRunCancelled(victim.runId)).toBe(false)
      expect(m.receipts).toEqual(receipts)
      expect(await workflows.getWorkflowRunById({ runId: victim.runId })).toEqual(snapshot)
      expect(await m.memory.getThreadById({ threadId: victim.threadId })).toEqual(victimThread)
      expect(await readCopilotThreadOwnership(victimScope, victim.threadId)).toEqual(victimOwner)
      expect(await m.memory.getThreadById({ threadId })).toEqual(ownThread)
      expect(await readCopilotThreadOwnership(scope, threadId)).toBeNull()
      expect(m.dispatch).not.toHaveBeenCalled()
      expect(m.jobs.size).toBe(0)
      expect(m.contacts).toHaveLength(1)
      expect(response.status).toBe(409)
    }
  )

  it('refuses to resume cancelled work after restart and deletes its native receipts with the thread', async () => {
    setModel({ tool: 'rename_workflow', args: { entityId: 'workflow', name: 'Renamed' } })
    const initial = suspended((await message({ accessLevel: 'limited' })).result)
    const original = initial.pending[0]
    const charges = m.accept.mock.calls.length
    expect(
      (await command({ command: 'cancel', threadId: initial.threadId, runId: initial.runId }))
        .result
    ).toMatchObject({ status: 'cancel_requested' })
    restart()
    expect(await pending(initial.threadId)).toEqual([])
    expect(
      (
        await command({
          command: 'tool.approve',
          target: original.target,
        })
      ).result
    ).toMatchObject({ status: 'refused' })
    expect(m.route).not.toHaveBeenCalled()
    expect(m.contacts).toHaveLength(1)
    expect(m.accept).toHaveBeenCalledTimes(charges)
    expect((await m.agent.listSuspendedRuns({ threadId: initial.threadId })).runs).toEqual([])
    expect(
      (await command({ command: 'thread.delete', threadId: initial.threadId })).result
    ).toMatchObject({ status: 'updated', operation: 'thread.delete' })
    expect((await m.agent.listSuspendedRuns({ threadId: initial.threadId })).runs).toEqual([])
    expect(await m.memory.getThreadById({ threadId: initial.threadId })).toBeNull()
    expect(await isCopilotRunCancelled(initial.runId)).toBe(false)
    expect(await threadClaims()).toHaveLength(0)
  })

  it('uses one native preflight without polling while generation runs or after browser suspension', async () => {
    setModel({ tool: 'sleep', args: { seconds: 1 } }, { text: 'Continued answer' })
    const entered = deferred()
    const finish = deferred()
    const generate = m.model.doStream.bind(m.model)
    const provider = vi.spyOn(m.model, 'doStream').mockImplementation(async (input) => {
      entered.resolve()
      await finish.promise
      return generate(input)
    })
    const operations: string[] = []
    const nativeFetch = globalThis.fetch
    const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const request = new Request(input, init)
      operations.push((await request.clone().json()).operation)
      return nativeFetch(input, init)
    })
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const responding = message({ accessLevel: 'full' })
    try {
      await entered.promise
      expect(operations.filter((operation) => operation === 'active')).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(2000)
      expect(operations.filter((operation) => operation === 'active')).toHaveLength(1)
      finish.resolve()
      const initial = suspended((await responding).result)
      expect((await readCopilotThreadOwnership(scope, initial.threadId))?.live).toBe(false)
      await vi.advanceTimersByTimeAsync(2000)
      expect(operations.filter((operation) => operation === 'active')).toHaveLength(1)
      expect(operations).not.toContain('cancel')
      expect(await isCopilotRunCancelled(initial.runId)).toBe(false)
      expect(await pending(initial.threadId)).toEqual(initial.pending)
      expect(initial.pending[0]).toMatchObject({ stage: 'result', target: { toolName: 'sleep' } })
      vi.useRealTimers()
      expect(
        (
          await command({
            command: 'tool.result',
            target: initial.pending[0].target,
            assertion: { kind: 'timer.completed', data: { success: true, seconds: 1 } },
          })
        ).result
      ).toMatchObject({ status: 'success', text: 'Continued answer' })
    } finally {
      finish.resolve()
      await responding
      provider.mockRestore()
      transport.mockRestore()
      vi.useRealTimers()
    }
  })

  it('honors Stop recorded between a Studio handback and the next native step', async () => {
    setModel({ tool: 'search_online', args: { query: 'test' } })
    m.route.mockResolvedValueOnce({
      results: [],
      query: 'test',
      type: 'search',
      totalResults: 0,
      source: 'exa',
    })
    const nativeFetch = globalThis.fetch
    let checks = 0
    const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const { identity, operation } = await new Request(input, init).json()
      if (operation === 'active' && ++checks === 2)
        await cancelCopilotRun({ scope, threadId: identity.threadId, runId: identity.runId })
      return nativeFetch(input, init)
    })
    try {
      const { result } = await message({ accessLevel: 'full' })
      expect(result).toMatchObject({ status: 'aborted', pending: [] })
      expect(m.contacts).toHaveLength(1)
      expect(m.route).toHaveBeenCalledTimes(1)
    } finally {
      transport.mockRestore()
    }
  })

  it('aborts remote model generation through Trigger input after Studio restarts', async () => {
    m.triggerState.mockResolvedValue({ mode: 'trigger' })
    m.startJobs = false
    const finish = deferred()
    setModel({
      text: (async function* () {
        yield 'Started'
        await finish.promise
      })(),
    })
    const accepted = await admittedMessage()
    const running = executeJob(accepted.runId)
    try {
      await vi.waitFor(() => expect(m.contacts).toHaveLength(1))
      const signal = (m.contacts[0] as { abortSignal: AbortSignal }).abortSignal
      m.pubsub = new EventEmitterPubSub()
      restart()
      for (const foreign of [
        { ...scope, actorUserId: 'other' },
        { ...scope, workspaceId: 'other' },
      ]) {
        expect(
          (await command({ command: 'cancel', ...accepted, scope: foreign })).response.ok
        ).toBe(false)
        expect(
          (
            await command({
              command: 'thread.observe',
              threadId: accepted.threadId,
              scope: foreign,
            })
          ).response.ok
        ).toBe(false)
      }
      expect(copilotStop.send).not.toHaveBeenCalled()
      expect(copilotOutput.read).not.toHaveBeenCalled()
      const stopping = stopRun(accepted)
      await vi.waitFor(() => expect(signal.aborted).toBe(true))
      expect(copilotStop.send).toHaveBeenCalledExactlyOnceWith(`trigger-${accepted.runId}`, {
        runId: accepted.runId,
      })
      finish.resolve()
      await running
      expect((await stopping).result).toMatchObject({ status: 'cancel_requested' })
      expect(await readCopilotThreadRun(scope, accepted.threadId)).toBeUndefined()
      expect(triggerEvents.listenerCount(`stop:trigger-${accepted.runId}`)).toBe(0)
    } finally {
      finish.resolve()
      await running
    }
  })

  it('propagates worker cancellation before draining a dispatched Studio tool', async () => {
    m.startJobs = false
    setModel({ tool: 'search_online', args: { query: 'test' } })
    const entered = deferred()
    const finish = deferred()
    let toolSignal: AbortSignal | undefined
    m.route.mockImplementationOnce(async (_name, _args, context) => {
      toolSignal = context.signal
      entered.resolve()
      await finish.promise
      toolSignal?.throwIfAborted()
      return { results: [], query: 'test', type: 'search', totalResults: 0, source: 'exa' }
    })
    const accepted = await admittedMessage({ accessLevel: 'full' })
    const controller = new AbortController()
    let settled = false
    const running = executeCopilotJob(
      m.jobs.get(accepted.runId)!.payload,
      controller.signal,
      'local'
    ).finally(() => {
      settled = true
    })
    try {
      await entered.promise
      controller.abort(new Error('Trigger run cancelled'))
      await vi.waitFor(async () => {
        expect(await isCopilotRunCancelled(accepted.runId)).toBe(true)
        expect(toolSignal?.aborted).toBe(true)
      })
      expect(settled).toBe(false)
      expect(await readCopilotThreadRun(scope, accepted.threadId)).toBe(accepted.runId)
      await expect(
        claimCopilotThread(scope, accepted.threadId, 'competing-run')
      ).rejects.toMatchObject({ status: 409 })
      finish.resolve()
      await running
      expect(
        (await m.memory.getThreadById({ threadId: accepted.threadId }))!.metadata!.copilotJob
      ).toMatchObject({ status: 'aborted' })
      expect(await readCopilotThreadRun(scope, accepted.threadId)).toBeUndefined()
    } finally {
      // Unblock the baseline implementation even when it misses the parent cancellation.
      await cancelCopilotRun({ scope, threadId: accepted.threadId, runId: accepted.runId })
      finish.resolve()
      await running
    }
  })

  it.each(['connection reset', 'gateway timeout', 'malformed response'] as const)(
    'retains an executing Studio tool after a %s',
    async (failure) => {
      m.startJobs = false
      setModel({ tool: 'rename_workflow', args: { entityId: 'workflow', name: 'Changed' } })
      const entered = deferred()
      const finish = deferred()
      let remote: Promise<unknown> | undefined
      m.route.mockImplementationOnce(async () => {
        entered.resolve()
        await finish.promise
        return renamedWorkflow
      })
      const nativeFetch = globalThis.fetch
      const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const request = new Request(input, init)
        const { operation } = await request.clone().json()
        const server = nativeFetch(input, init)
        if (operation !== 'tool') return server
        remote = server
        void remote.catch(() => undefined)
        await entered.promise
        if (failure === 'connection reset') throw new TypeError('fetch failed: ECONNRESET')
        return failure === 'gateway timeout'
          ? Response.json({ error: { message: 'Gateway timeout' } }, { status: 504 })
          : Response.json({ result: {} })
      })
      vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
      const accepted = await admittedMessage({ accessLevel: 'full' })
      const running = executeCopilotJob(m.jobs.get(accepted.runId)!.payload, undefined, 'local')
      try {
        await entered.promise
        const owner = await readCopilotThreadOwnership(scope, accepted.threadId)
        expect(owner?.live).toBe(true)
        expect(
          (await m.memory.getThreadById({ threadId: accepted.threadId }))!.metadata!.copilotJob
        ).not.toHaveProperty('status')
        expect(m.contacts).toHaveLength(1)
        expect((await message({ threadId: accepted.threadId })).result.status).toBe('refused')
        const deadline = owner!.leaseExpiresAt!.getTime()
        await vi.advanceTimersByTimeAsync(THREAD_LEASE_MS * 2)
        const held = await readCopilotThreadOwnership(scope, accepted.threadId)
        expect(held?.live).toBe(true)
        expect(held!.leaseExpiresAt!.getTime()).toBeGreaterThan(deadline)
        expect((await message({ threadId: accepted.threadId })).result.status).toBe('refused')
        finish.resolve()
        await remote!.catch(() => undefined)
        await running
        expect(
          (await m.memory.getThreadById({ threadId: accepted.threadId }))?.metadata?.copilotJob
        ).toMatchObject({ status: 'failed' })
        m.startJobs = true
        setModel({ text: 'Recovered answer' })
        expect((await message({ threadId: accepted.threadId })).result).toMatchObject({
          status: 'success',
          text: 'Recovered answer',
        })
      } finally {
        finish.resolve()
        await remote?.catch(() => undefined)
        await running
        transport.mockRestore()
        vi.useRealTimers()
      }
    }
  )

  it.each(['approval', 'review'])(
    'retains a resumed %s writer until its approved effect settles despite cancellation',
    async (stage) => {
      setModel({ tool: 'rename_workflow', args: { entityId: 'workflow', name: 'Changed' } })
      let initial = suspended((await message({ accessLevel: 'limited' })).result)
      if (stage === 'review') {
        m.route.mockResolvedValueOnce({ requiresReview: true, reviewBaseStateHash: 'base' })
        initial = suspended(
          (
            await command({
              command: 'tool.approve',
              target: initial.pending[0].target,
            })
          ).result
        )
      }
      const entered = deferred()
      const effect = deferred()
      const cancelling = deferred()
      const cancellation = deferred()
      m.cancelInsert.mockImplementationOnce(async () => {
        cancelling.resolve()
        await cancellation.promise
      })
      let settled = false
      let signal: AbortSignal | undefined
      m.route.mockImplementationOnce(async (_name, _args, context) => {
        signal = context.signal
        entered.resolve()
        await effect.promise
        settled = true
        return renamedWorkflow
      })
      let acknowledged = false
      const stoppingAbort = vi.spyOn(m.pubsub, 'publish')
      const stopping = command({
        command: 'cancel',
        threadId: initial.threadId,
        runId: initial.runId,
      }).then((result) => {
        acknowledged = true
        return result
      })
      await cancelling.promise
      restart()
      const continuing = command({
        command: stage === 'approval' ? 'tool.approve' : 'tool.execute',
        target: initial.pending[0].target,
        ...(stage === 'review' ? { action: 'review.accept' } : {}),
      })
      await entered.promise
      const observing = new AbortController()
      const observation = await executeCopilotCommand(
        { command: 'thread.observe', workspaceId: scope.workspaceId, threadId: initial.threadId },
        scope.actorUserId,
        observing.signal
      )
      let cancellationObserved = false
      const observationCompleted = (async () => {
        for await (const event of readEvents<CopilotThreadEvent>(observation.body!)) {
          if (event.type === 'thread.status' && event.status === 'aborted') {
            cancellationObserved = true
            return event
          }
        }
        throw new Error('Studio cancellation status was not delivered')
      })()
      cancellation.resolve()
      try {
        await vi.waitFor(() => expect(signal?.aborted).toBe(true))
        expect(stoppingAbort).toHaveBeenCalledWith(AGENT_CONTROL_TOPIC(initial.runId), {
          type: AgentControlEventTypes.ABORT_REQUEST,
          runId: initial.runId,
          data: {},
        })
        await new Promise<void>((resolve) => setImmediate(resolve))
        expect(cancellationObserved).toBe(false)
        expect(settled).toBe(false)
        expect(acknowledged).toBe(false)
        expect(await readCopilotThreadRun(scope, initial.threadId)).toBe(initial.runId)
        await expect(
          claimCopilotThread(scope, initial.threadId, 'competing-run')
        ).rejects.toMatchObject({
          status: 409,
        })
      } finally {
        effect.resolve()
        try {
          await continuing
          expect((await stopping).result).toMatchObject({ status: 'cancel_requested' })
          expect(await observationCompleted).toMatchObject({
            type: 'thread.status',
            runId: initial.runId,
            status: 'aborted',
          })
        } finally {
          observing.abort()
        }
      }
      expect(settled).toBe(true)
      expect(await readCopilotThreadRun(scope, initial.threadId)).toBeUndefined()
      expect(await pending(initial.threadId)).toEqual([])
      setModel({ text: 'Continued after Stop' })
      expect((await message({ threadId: initial.threadId })).result).toMatchObject({
        status: 'success',
        text: 'Continued after Stop',
      })
    }
  )
  it.each(['before worker start', 'during Studio readback', 'during replay delivery'])(
    'keeps an admitted workflow available to Stop after a readback is interrupted %s',
    async (interruption) => {
      setModel(workflowCall)
      const initial = suspended((await message({ accessLevel: 'full' })).result)
      const { target } = initial.pending[0]
      const run = { scope, threadId: target.threadId, runId: target.runId }
      await db.transaction((tx) => claimCopilotWorkflowAdmission(run, target.toolCallId, tx))
      m.startJobs = false
      m.triggerState.mockResolvedValue({ mode: 'trigger' })
      const { response } = await command({ command: 'tool.execute', action: 'readback', target })
      expect(response.status).toBe(202)
      const [job] = m.jobs.values()
      if (interruption === 'before worker start') {
        await finalizeCopilotJob(job.payload, 'Interrupted before readback')
      } else if (interruption === 'during replay delivery') {
        m.executionLog.mockResolvedValueOnce({
          executionId: nativeToolCallId(target),
          level: 'info',
          startedAt: new Date(),
          endedAt: new Date(),
          totalDurationMs: 1,
          executionData: { finalOutput: { done: true } },
        })
        const blobs = (await m.storage.getStore('blobs'))!
        vi.spyOn(blobs, 'put').mockRejectedValueOnce(new Error('Replay storage write failed'))
        await executeJob(job.id)
        expect((await readCopilotJob(scope, run.threadId))?.status).toBe('failed')
      } else {
        const entered = deferred()
        const finish = deferred()
        m.executionLog.mockImplementationOnce(async () => {
          entered.resolve()
          await finish.promise
          throw new NativeTargetError('Original workflow execution has no terminal result', 409)
        })
        const controller = new AbortController()
        const running = executeJob(job.id, controller.signal)
        await entered.promise
        controller.abort()
        finish.resolve()
        await running
      }
      restart()
      expect(await pending(run.threadId)).toEqual(initial.pending)
      m.cancelWorkflow.mockResolvedValue({ status: 'cancelling' })
      expect((await stopRun(run)).result).toEqual({ status: 'cancel_requested', runId: run.runId })
      expect(m.cancelWorkflow).toHaveBeenCalledExactlyOnceWith({
        pendingExecutionId: nativeToolCallId(target),
        userId: scope.actorUserId,
        workflowId: workflowCall.args.entityId,
      })
      expect(await pending(run.threadId)).toEqual([])
      expect(m.contacts).toHaveLength(1)
    }
  )
  it('retains an admitted resume until cancellation settles its preflight', async () => {
    setModel({ tool: 'rename_workflow', args: { entityId: 'workflow', name: 'Changed' } })
    const initial = suspended((await message({ accessLevel: 'limited' })).result)
    const entered = deferred()
    const preflight = deferred()
    m.resolve.mockImplementationOnce(async () => {
      entered.resolve()
      await preflight.promise
      return { providerId: 'configured', modelId: 'model', apiKey: 'admin-key' }
    })
    const continuing = command({
      command: 'tool.approve',
      target: initial.pending[0].target,
    })
    await entered.promise
    const stopping = command({
      command: 'cancel',
      threadId: initial.threadId,
      runId: initial.runId,
    })
    try {
      await vi.waitFor(async () => expect(await isCopilotRunCancelled(initial.runId)).toBe(true))
      await expect(claimCopilotThread(scope, initial.threadId, 'next-run')).rejects.toMatchObject({
        status: 409,
      })
      preflight.resolve()
      expect((await continuing).result.status).not.toBe('success')
      expect((await stopping).result).toMatchObject({ status: 'cancel_requested' })
      expect(m.route).not.toHaveBeenCalled()
      expect(await readCopilotThreadRun(scope, initial.threadId)).toBeUndefined()
    } finally {
      preflight.resolve()
      await Promise.all([continuing, stopping])
    }
  })
  it('admits only one of two continuations prepared from the same suspension', async () => {
    setModel({ tool: 'rename_workflow', args: { entityId: 'workflow', name: 'Changed' } })
    const initial = suspended((await message({ accessLevel: 'limited' })).result)
    const ready = deferred()
    const preflight = deferred()
    const effect = deferred()
    const executing = deferred()
    m.resolve.mockImplementation(async () => {
      ready.resolve()
      await preflight.promise
      return { providerId: 'configured', modelId: 'model', apiKey: 'admin-key' }
    })
    m.route.mockImplementationOnce(async () => {
      executing.resolve()
      await effect.promise
      return renamedWorkflow
    })
    const statuses: string[] = []
    const attempts = [0, 1].map(() =>
      command({
        command: 'tool.approve',
        target: initial.pending[0].target,
      }).then(({ result }) => {
        statuses.push(result.status)
      })
    )
    await ready.promise
    try {
      await vi.waitFor(() => expect(statuses).toHaveLength(1))
      preflight.resolve()
      await executing.promise
      expect(statuses[0]).toBe('refused')
      expect(await readCopilotThreadRun(scope, initial.threadId)).toBe(initial.runId)
      expect(m.route).toHaveBeenCalledOnce()
    } finally {
      preflight.resolve()
      effect.resolve()
      await Promise.all(attempts)
    }
    expect(statuses.sort()).toEqual(['refused', 'success'])
  })
  it('clears a rejected native resume and accepts a new message in the same conversation', async () => {
    setModel({ tool: 'rename_workflow', args: { entityId: 'workflow', name: 'Changed' } })
    const initial = suspended((await message({ accessLevel: 'limited' })).result)
    vi.spyOn(m.agent, 'approveToolCall').mockRejectedValueOnce(new Error('Native resume rejected'))
    expect(
      (
        await command({
          command: 'tool.approve',
          target: initial.pending[0].target,
        })
      ).result
    ).toMatchObject({ status: 'failed' })
    expect((await readCopilotThreadOwnership(scope, initial.threadId))?.live).toBe(false)
    expect(await pending(initial.threadId)).toEqual([])
    expect(
      (
        await command({
          command: 'tool.approve',
          target: initial.pending[0].target,
        })
      ).result
    ).toMatchObject({ status: 'refused' })
    expect((await message({ threadId: initial.threadId })).result).toMatchObject({
      status: 'success',
      threadId: initial.threadId,
    })
    expect(m.route).not.toHaveBeenCalled()
  })
  it.each(
    ['replay', 'discovery'].flatMap((failure) =>
      ['private dispatch', 'approval', 'following approval'].map((suspension) => ({
        failure,
        suspension,
      }))
    )
  )(
    'recovers $suspension after $failure storage fails without hiding native pending work',
    async ({ failure, suspension }) => {
      m.triggerState.mockResolvedValue({ mode: failure === 'replay' ? 'trigger' : 'local' })
      const approval = suspension !== 'private dispatch'
      const following = suspension === 'following approval'
      const search = { tool: 'search_online', args: { query: 'test' } }
      setModel(
        ...(following ? [search] : []),
        approval
          ? { tool: 'rename_workflow', args: { entityId: 'workflow', name: 'Changed' } }
          : search,
        { text: 'Continued' }
      )
      m.route.mockResolvedValue({
        results: [],
        query: 'test',
        type: 'search',
        totalResults: 0,
        source: 'exa',
      })
      const failed = vi.fn()
      const failedWrite = following ? 4 : 2
      let writes = 0
      if (failure === 'replay') {
        const blobs = (await m.storage.getStore('blobs'))!
        const put = blobs.put.bind(blobs)
        vi.spyOn(blobs, 'put').mockImplementation(async (entry) => {
          if (++writes === failedWrite) {
            failed(entry)
            throw new Error('Replay storage write failed')
          }
          await put(entry)
        })
      } else {
        const list = m.agent.listSuspendedRuns.bind(m.agent)
        vi.spyOn(m.agent, 'listSuspendedRuns').mockImplementation(async (options) => {
          const result = await list(options)
          const call = result.runs
            .flatMap((run) => run.toolCalls)
            .find((call) => call.toolName === (approval ? 'rename_workflow' : 'search_online'))
          if (call && !failed.mock.calls.length) {
            failed(call)
            throw new Error('Storage unavailable')
          }
          return result
        })
      }
      const { result } = await message({ accessLevel: approval ? 'limited' : 'full' })
      expect(result).toMatchObject({ status: 'failed', error: { code: 'GENERATION_FAILED' } })
      if (result.status !== 'failed' || !('pending' in result))
        throw new Error(JSON.stringify(result))
      expect(failed).toHaveBeenCalledOnce()
      if (failure === 'replay') expect(writes).toBe(failedWrite)
      else
        expect(failed.mock.calls[0][0]).toMatchObject(
          approval
            ? { requiresApproval: true }
            : { suspendPayload: expect.objectContaining({ studioDispatch: true }) }
        )
      const { threadId, runId } = result
      restart()
      if (approval) {
        expect(result.pending).toMatchObject([
          { stage: 'approval', target: { toolName: 'rename_workflow', runId } },
        ])
        expect(await pending(threadId)).toEqual(result.pending)
        expect(await readCopilotThreadRun(scope, threadId)).toBe(runId)
        expect((await message({ threadId })).result.status).toBe('refused')
        if (failure === 'discovery' && !following) {
          expect((await stopRun({ threadId, runId })).result.status).toBe('cancel_requested')
          expect((await message({ threadId })).result).toMatchObject({
            status: 'success',
            text: 'Continued',
          })
        } else
          expect(
            (await command({ command: 'tool.decline', target: result.pending[0].target })).result
          ).toMatchObject({ status: 'success', text: 'Continued' })
      } else {
        expect(result.pending).toEqual([])
        expect(
          await (await m.storage.getStore('workflows'))!.getWorkflowRunById({ runId })
        ).toBeNull()
        expect(await readCopilotThreadRun(scope, threadId)).toBeUndefined()
        expect(await threadClaims()).toHaveLength(0)
        const next = await message({ threadId })
        expect(next.response.status).toBe(202)
        expect(next.result).toMatchObject({ status: 'success', text: 'Continued' })
        expect((await command({ command: 'thread.delete', threadId })).result).toMatchObject({
          status: 'updated',
          operation: 'thread.delete',
        })
        expect(await m.memory.getThreadById({ threadId })).toBeNull()
      }
      expect(
        (await m.agent.listSuspendedRuns({ threadId, ...nativeConversationIdentity(scope) })).runs
      ).toEqual([])
      expect(await threadClaims()).toHaveLength(0)
      expect(m.route).toHaveBeenCalledTimes(following ? 1 : 0)
      expect(m.contacts).toHaveLength(following ? 3 : 2)
    }
  )
  it.each(
    [409, 422].flatMap((status) => ['approval', 'review'].map((stage) => ({ status, stage })))
  )('blocks revoked configuration ($status) on cold $stage resume', async ({ status, stage }) => {
    setModel({ tool: 'rename_workflow', args: { entityId: 'workflow', name: 'Renamed' } })
    let initial = suspended((await message({ accessLevel: 'limited' })).result)
    if (stage === 'review') {
      m.route.mockResolvedValueOnce({ requiresReview: true, reviewBaseStateHash: 'original-base' })
      initial = suspended(
        (
          await command({
            command: 'tool.approve',
            target: initial.pending[0].target,
          })
        ).result
      )
    }
    const admissions = m.admit.mock.calls.length
    const charges = m.accept.mock.calls.length
    const dispatches = m.route.mock.calls.length
    const receipts = m.receipts.size
    const models = vi.mocked(createNativeModel).mock.calls.length
    const error = new NativeTargetError(
      status === 409 ? 'The Copilot API key is not configured' : 'Copilot model unavailable',
      status
    )
    m.resolve.mockRejectedValue(error)
    restart()

    expect(
      (
        await command({
          command: stage === 'approval' ? 'tool.approve' : 'tool.execute',
          target: initial.pending[0].target,
          ...(stage === 'review' ? { action: 'review.accept' } : {}),
        })
      ).result
    ).toMatchObject({
      status: 'failed',
      error: { code: status === 409 ? 'STALE_TARGET' : 'INVALID_REQUEST', message: error.message },
    })
    expect(m.resolve).toHaveBeenLastCalledWith('configured/model', undefined)
    expect(m.route).toHaveBeenCalledTimes(dispatches)
    expect(m.receipts.size).toBe(receipts + 1)
    expect(m.contacts).toHaveLength(1)
    expect(createNativeModel).toHaveBeenCalledTimes(models)
    expect(m.admit).toHaveBeenCalledTimes(admissions)
    expect(m.accept).toHaveBeenCalledTimes(charges)
    expect(await pending(initial.threadId)).toEqual(initial.pending)
    expect(
      (await command({ command: 'thread.observe', threadId: initial.threadId })).result
    ).toMatchObject({ status: 'history' })
    expect(
      (await command({ command: 'cancel', threadId: initial.threadId, runId: initial.runId }))
        .result
    ).toMatchObject({ status: 'cancel_requested' })
    expect(await threadClaims()).toHaveLength(0)
  })
  it('rejects a claimed run mismatch and makes unclaimed cancellation a harmless no-op', async () => {
    setModel(
      { tool: 'rename_workflow', args: { entityId: 'first', name: 'First' } },
      { tool: 'rename_workflow', args: { entityId: 'second', name: 'Second' } }
    )
    const first = suspended((await message()).result)
    const second = suspended((await message()).result)
    const cancel = { command: 'cancel', threadId: first.threadId, runId: second.runId }
    expect((await command(cancel)).response.status).toBe(403)
    expect(await isCopilotRunCancelled(first.runId)).toBe(false)
    await command({ ...cancel, runId: first.runId })
    expect((await command(cancel)).result).toMatchObject({ status: 'cancel_requested' })
    expect(await isCopilotRunCancelled(second.runId)).toBe(false)
    expect(await pending(second.threadId)).toHaveLength(1)
  })
  it('acknowledges cancellation when a newer turn acquires the conversation during cleanup', async () => {
    setModel({ tool: 'rename_workflow', args: { entityId: 'workflow', name: 'Renamed' } })
    const initial = suspended((await message({ accessLevel: 'limited' })).result)
    const workflows = (await m.storage.getStore('workflows'))!
    const readOwner = workflows.getRunOwnership.bind(workflows)
    let successor: Awaited<ReturnType<typeof claimCopilotThread>> | undefined
    const spy = vi.spyOn(workflows, 'getRunOwnership').mockImplementation(async (input) => {
      const owner = await readOwner(input)
      if (!owner?.live && !successor && (await isCopilotRunCancelled(initial.runId)))
        successor = await claimCopilotThread(scope, initial.threadId, 'next-run')
      return owner
    })
    try {
      expect(
        (await command({ command: 'cancel', threadId: initial.threadId, runId: initial.runId }))
          .result
      ).toMatchObject({ status: 'cancel_requested' })
      expect(await readCopilotThreadRun(scope, initial.threadId)).toBe('next-run')
      expect(await workflows.getWorkflowRunById({ runId: initial.runId })).toBeNull()
    } finally {
      spy.mockRestore()
      await successor?.release()
    }
  })

  it('refuses to recreate a thread deleted after preflight but before writer admission', async () => {
    setModel({ text: 'Must not run' })
    const threadId = crypto.randomUUID()
    await m.memory.createThread({ threadId, ...nativeConversationIdentity(scope) })
    const memory = (await m.storage.getStore('memory'))!
    const raiseFence = memory.raiseRunFence.bind(memory)
    const spy = vi.spyOn(memory, 'raiseRunFence').mockImplementationOnce(async (fence) => {
      await m.memory.deleteThread(threadId)
      return raiseFence(fence)
    })
    try {
      expect((await message({ threadId })).result).toMatchObject({
        status: 'refused',
        error: { code: 'INVALID_REQUEST', message: 'Copilot thread is unavailable' },
      })
      expect(m.admit).not.toHaveBeenCalled()
      expect(m.contacts).toHaveLength(0)
      expect(await m.memory.getThreadById({ threadId })).toBeNull()
      expect(await memory.listMessages({ threadId, perPage: false })).toMatchObject({
        messages: [],
      })
      expect(await threadClaims()).toHaveLength(0)
    } finally {
      spy.mockRestore()
    }
  })

  it('returns HTTP 409 for stale deletion without changing native history or receipts', async () => {
    m.triggerState.mockResolvedValue({ mode: 'trigger' })
    setModel({ tool: 'rename_workflow', args: { entityId: 'workflow', name: 'Renamed' } })
    const initial = suspended((await message({ accessLevel: 'limited' })).result)
    await command({ command: 'cancel', threadId: initial.threadId, runId: initial.runId })
    const memory = (await m.storage.getStore('memory'))!
    const history = await memory.listMessages({ threadId: initial.threadId, perPage: false })
    const receipts = new Map(m.receipts)
    const refs = (await readCopilotJob(scope, initial.threadId))!.replay!
    const blobs = (await m.storage.getStore('blobs'))!
    expect(receipts.size).toBeGreaterThan(0)
    vi.mocked(runtime.deleteNativeThread).mockImplementationOnce(async (_threadId, fence) => {
      throw new RunFenceConflictError(fence, 'deleteThread')
    })

    const outcome = await command({ command: 'thread.delete', threadId: initial.threadId })
    expect(outcome.response.status).toBe(409)
    expect(outcome.result).toMatchObject({ status: 'refused', error: { code: 'STALE_TARGET' } })
    expect(await m.memory.getThreadById({ threadId: initial.threadId })).not.toBeNull()
    expect(await memory.listMessages({ threadId: initial.threadId, perPage: false })).toEqual(
      history
    )
    expect(m.receipts).toEqual(receipts)
    expect((await blobs.getMany(refs)).size).toBe(refs.length)
    expect(await threadClaims()).toHaveLength(0)
  })

  it.each(['timeout', 'aborted'])(
    'does not unlock a live writer when cancellation waiting is %s',
    async (reason) => {
      setModel({ text: 'Original answer' }, { text: 'Continue here' })
      const initial = (await message()).result
      if (initial.status !== 'success') throw new Error(JSON.stringify(initial))
      const owner = await claimCopilotThread(scope, initial.threadId, initial.runId)
      const deadline = new AbortController()
      const abort = new AbortController()
      const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal)
      try {
        const stopping = executeCopilotCommand(
          {
            command: 'cancel',
            workspaceId: scope.workspaceId,
            threadId: initial.threadId,
            runId: initial.runId,
          },
          scope.actorUserId,
          abort.signal
        )
        await vi.waitFor(async () => expect(await isCopilotRunCancelled(initial.runId)).toBe(true))
        if (reason === 'timeout') deadline.abort(new DOMException('Timed out', 'TimeoutError'))
        else abort.abort(new DOMException('Cancelled request', 'AbortError'))
        const response = await stopping
        expect(response.status).toBe(503)
        expect(await response.json()).toMatchObject({ status: 'failed' })
        expect(await readCopilotThreadRun(scope, initial.threadId)).toBe(initial.runId)
        expect((await message({ threadId: initial.threadId })).result).toMatchObject({
          status: 'refused',
        })
        expect(
          (await command({ command: 'thread.delete', threadId: initial.threadId })).result
        ).toMatchObject({ status: 'refused' })
      } finally {
        timeout.mockRestore()
        await owner.release()
      }
      expect((await message({ threadId: initial.threadId })).result).toMatchObject({
        status: 'success',
        threadId: initial.threadId,
        text: 'Continue here',
      })
      expect(await readCopilotThreadRun(scope, initial.threadId)).toBeUndefined()
    }
  )
  it.each(['conflict', 'error'])(
    'releases ownership when memory fence admission returns %s',
    async (failure) => {
      const threadId = crypto.randomUUID()
      await m.memory.createThread({ threadId, ...nativeConversationIdentity(scope) })
      const memory = (await m.storage.getStore('memory'))!
      const spy = vi.spyOn(memory, 'raiseRunFence').mockImplementationOnce(async () => {
        if (failure === 'error') throw new Error('Memory storage unavailable')
        return false
      })
      try {
        expect((await message({ threadId })).result.status).toBe(
          failure === 'conflict' ? 'refused' : 'failed'
        )
        expect(await threadClaims()).toHaveLength(0)
        expect(m.contacts).toHaveLength(0)
        setModel({ text: 'Retry answer' })
        expect((await message({ threadId })).result.status).toBe('success')
      } finally {
        spy.mockRestore()
      }
    }
  )

  it.each(['saveMessages', 'deleteMessages', 'new-message', 'assistant-save'] as const)(
    'rejects a stale writer delayed at %s after a successor completes',
    async (operation) => {
      const nativeAssistant = operation === 'assistant-save'
      const newMessage = nativeAssistant || operation === 'new-message'
      setModel(
        { text: 'Original answer' },
        ...(nativeAssistant ? [{ text: 'Stale answer' }] : []),
        {
          text: 'Successor answer',
        }
      )
      const initial = (await message()).result
      if (initial.status !== 'success') throw new Error(JSON.stringify(initial))
      const memory = (await m.storage.getStore('memory'))!
      const query = { threadId: initial.threadId, perPage: false as const }
      const history = await memory.listMessages(query)
      const messageId = history.messages.find((item) => item.role === 'user')!.id
      const entered = deferred()
      const gate = deferred()
      const save = memory.saveMessages.bind(memory)
      const remove = memory.deleteMessages.bind(memory)
      let held = false
      const spy =
        operation === 'deleteMessages'
          ? vi.spyOn(memory, operation).mockImplementationOnce(async (...args) => {
              entered.resolve()
              await gate.promise
              return remove(...args)
            })
          : vi.spyOn(memory, 'saveMessages').mockImplementation(async (input) => {
              if (
                !held &&
                (!nativeAssistant || input.messages.some((item) => item.role === 'assistant'))
              ) {
                held = true
                entered.resolve()
                await gate.promise
              }
              return save(input)
            })
      vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
      const editing = message({
        threadId: initial.threadId,
        ...(newMessage ? {} : { messageId }),
        input: { content: 'Stale writer prompt' },
      })
      try {
        await entered.promise
        const owner = await readCopilotThreadOwnership(scope, initial.threadId)
        vi.setSystemTime(owner!.leaseExpiresAt!.getTime() + 1)
        restart()
        const abort = vi.spyOn(m.pubsub, 'publish')
        expect(
          (
            await message({
              threadId: initial.threadId,
              messageId,
              input: { content: 'Successor prompt' },
            })
          ).result
        ).toMatchObject({ status: 'success', text: 'Successor answer' })
        const completedHistory = structuredClone(await memory.listMessages(query))
        const completedJob = structuredClone(
          (await m.memory.getThreadById({ threadId: initial.threadId }))!.metadata!.copilotJob
        )
        gate.resolve()
        await editing
        expect(await memory.listMessages(query)).toEqual(completedHistory)
        expect(
          (await m.memory.getThreadById({ threadId: initial.threadId }))!.metadata!.copilotJob
        ).toEqual(completedJob)
        expect(
          abort.mock.calls.some(([, event]) => event.type === AgentControlEventTypes.ABORT_REQUEST)
        ).toBe(false)
      } finally {
        gate.resolve()
        await editing
        spy.mockRestore()
        vi.useRealTimers()
      }
    }
  )

  it('retries Trigger Stop while the native writer drains after Studio restarts', async () => {
    m.triggerState.mockResolvedValue({ mode: 'trigger' })
    setModel({ text: 'Original answer' }, { text: 'Delayed persisted answer' })
    const initial = (await message()).result
    if (initial.status !== 'success') throw new Error(JSON.stringify(initial))
    const memory = (await m.storage.getStore('memory'))!
    const save = memory.saveMessages.bind(memory)
    const writing = deferred()
    const gate = deferred()
    let held = false
    let persisted = false
    const spy = vi.spyOn(memory, 'saveMessages').mockImplementation(async (args) => {
      if (!held && args.messages.some((item) => item.role === 'assistant')) {
        held = true
        writing.resolve()
        await gate.promise
      }
      const result = await save(args)
      if (held) persisted = true
      return result
    })
    try {
      const response = await executeCopilotCommand(
        {
          workspaceId: scope.workspaceId,
          command: 'message',
          requestId: crypto.randomUUID(),
          model: 'configured/model',
          threadId: initial.threadId,
          input: { content: 'Keep ownership until persisted' },
        },
        scope.actorUserId
      )
      const first = await response.json()
      expect(first.status).toBe('accepted')
      await writing.promise
      m.pubsub = new EventEmitterPubSub()
      restart()
      vi.mocked(copilotStop.send).mockRejectedValueOnce(new Error('Input delivery failed'))
      expect((await stopRun(first)).response.status).toBe(503)
      expect(await isCopilotRunCancelled(first.runId)).toBe(true)
      expect(await readCopilotThreadRun(scope, first.threadId)).toBe(first.runId)
      const contacts = m.contacts.length
      let acknowledged = false
      const stopping = executeCopilotCommand(
        {
          command: 'cancel',
          workspaceId: scope.workspaceId,
          threadId: first.threadId,
          runId: first.runId,
        },
        scope.actorUserId
      ).then((response) => {
        acknowledged = true
        return response
      })
      await vi.waitFor(async () => expect(await isCopilotRunCancelled(first.runId)).toBe(true))
      await vi.waitFor(() => expect(copilotStop.send).toHaveBeenCalledTimes(2))
      expect(copilotStop.send).toHaveBeenLastCalledWith(`trigger-${first.runId}`, {
        runId: first.runId,
      })
      expect(m.contacts).toHaveLength(contacts)
      expect(acknowledged).toBe(false)
      expect(await readCopilotThreadRun(scope, first.threadId)).toBe(first.runId)
      expect(persisted).toBe(false)
      expect((await message({ threadId: first.threadId })).result).toMatchObject({
        status: 'refused',
      })
      gate.resolve()
      await Promise.all(m.executions.values())
      expect(await (await stopping).json()).toMatchObject({
        status: 'cancel_requested',
        runId: first.runId,
      })
      expect(persisted).toBe(true)
      expect(await readCopilotThreadRun(scope, first.threadId)).toBeUndefined()
      expect(await pending(first.threadId)).toEqual([])
      const history = await memory.listMessages({
        threadId: first.threadId,
        resourceId: nativeConversationIdentity(scope).resourceId,
        perPage: false,
        orderBy: { field: 'createdAt', direction: 'ASC' },
      })
      expect(
        history.messages.some(
          (item) =>
            item.role === 'user' &&
            item.content.parts.some(
              (part) => part.type === 'text' && part.text === 'Keep ownership until persisted'
            )
        )
      ).toBe(true)
      expect(
        (
          await message({
            threadId: first.threadId,
            messageId: history.messages[0].id,
            input: { content: 'Edited prompt' },
          })
        ).result
      ).toMatchObject({ status: 'success' })
    } finally {
      gate.resolve()
      spy.mockRestore()
    }
  })
})
