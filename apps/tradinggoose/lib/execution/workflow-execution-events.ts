import { db } from '@tradinggoose/db'
import { pendingExecution, workflowExecutionLogs } from '@tradinggoose/db/schema'
import { and, eq, or, type SQL, sql } from 'drizzle-orm'
import { createLogger } from '@/lib/logs/console/logger'
import { publicTraceSpans } from '@/lib/logs/public'
import { getRedisClient, getRedisStorageMode } from '@/lib/redis'
import type {
  WorkflowExecutionEvent,
  WorkflowExecutionEventEntry,
  WorkflowExecutionEventInput,
} from '@/lib/workflows/execution-events'
import { isTerminalWorkflowExecutionEvent } from '@/lib/workflows/execution-events'
import { workflowResumeJobId } from '@/lib/workflows/human-in-the-loop/types'
import type { ExecutionResult } from '@/executor/types'

const logger = createLogger('WorkflowExecutionEvents')
const BUFFER_KEY_PREFIX = 'workflow:execution:events:'
const BUFFER_TTL_SECONDS = 60 * 60
const BUFFER_EVENT_LIMIT = 1000

type MemoryExecutionEventStream = {
  events: WorkflowExecutionEventEntry[]
  nextEventId: number
  expiresAt: number
}

type WorkflowExecutionResultState =
  | { status: 'pending' | 'processing'; result: null; failureReason: null }
  | { status: 'completed' | 'failed'; result: ExecutionResult; failureReason: string | null }
  | { status: 'paused'; result: ExecutionResult; failureReason: null }

type WorkflowExecutionEventState = WorkflowExecutionResultState & {
  events: WorkflowExecutionEventEntry[]
}

type WorkflowExecutionLogStateRow = {
  level: string
  startedAt: Date
  endedAt: Date | null
  totalDurationMs: number | null
  executionData: unknown
}

const executionEventState = globalThis as typeof globalThis & {
  __TRADINGGOOSE_WORKFLOW_EVENT_STREAMS__?: Map<string, MemoryExecutionEventStream>
}
const memoryStreams = (executionEventState.__TRADINGGOOSE_WORKFLOW_EVENT_STREAMS__ ??= new Map<
  string,
  MemoryExecutionEventStream
>())

function eventsKey(pendingExecutionId: string) {
  return `${BUFFER_KEY_PREFIX}${pendingExecutionId}:events`
}

function sequenceKey(pendingExecutionId: string) {
  return `${BUFFER_KEY_PREFIX}${pendingExecutionId}:seq`
}

function canUseMemoryBuffer() {
  return typeof window === 'undefined' && getRedisStorageMode() === 'local'
}

function pruneExpiredMemoryStreams(now = Date.now()) {
  for (const [key, stream] of memoryStreams) {
    if (stream.expiresAt <= now) {
      memoryStreams.delete(key)
    }
  }
}

function getMemoryStream(pendingExecutionId: string) {
  pruneExpiredMemoryStreams()
  let stream = memoryStreams.get(pendingExecutionId)
  if (!stream) {
    stream = {
      events: [],
      nextEventId: 1,
      expiresAt: Date.now() + BUFFER_TTL_SECONDS * 1000,
    }
    memoryStreams.set(pendingExecutionId, stream)
  }
  return stream
}

function touchMemoryStream(stream: MemoryExecutionEventStream) {
  stream.expiresAt = Date.now() + BUFFER_TTL_SECONDS * 1000
}

function createEventEntry(params: {
  eventId: number
  pendingExecutionId: string
  workflowId: string
  input: WorkflowExecutionEventInput
}): WorkflowExecutionEventEntry {
  const event = {
    ...params.input,
    executionId: params.pendingExecutionId,
    workflowId: params.workflowId,
    timestamp: params.input.timestamp ?? new Date().toISOString(),
    eventId: params.eventId,
  } as WorkflowExecutionEvent

  return { eventId: params.eventId, event }
}

function parseEventEntry(value: string): WorkflowExecutionEventEntry | null {
  try {
    const entry = JSON.parse(value) as WorkflowExecutionEventEntry
    if (
      entry &&
      typeof entry === 'object' &&
      typeof entry.eventId === 'number' &&
      entry.event &&
      typeof entry.event === 'object'
    ) {
      return entry
    }
  } catch {
    return null
  }
  return null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

export function readQueuedExecutionMetadata(executionData: Record<string, unknown>) {
  const trigger = isRecord(executionData.trigger) ? executionData.trigger : {}
  const data = isRecord(trigger.data) ? trigger.data : {}
  return isRecord(data.queuedExecution) ? data.queuedExecution : null
}

export function createWorkflowExecutionResultFromLog(
  row: WorkflowExecutionLogStateRow
): WorkflowExecutionResultState {
  const executionData = isRecord(row.executionData) ? row.executionData : {}
  if (!row.endedAt) {
    if (isRecord(executionData.pause)) {
      return {
        status: 'paused',
        result: { success: true, status: 'paused', output: executionData.pause },
        failureReason: null,
      }
    }
    return {
      status: 'processing',
      result: null,
      failureReason: null,
    }
  }

  const queuedExecution = readQueuedExecutionMetadata(executionData)
  const traceSpans = Array.isArray(executionData.traceSpans)
    ? publicTraceSpans(executionData.traceSpans)
    : []
  const hasResponseBlock = executionData.hasResponseBlock === true
  const failed = row.level === 'error'
  const failureReason =
    failed && typeof executionData.errorMessage === 'string' ? executionData.errorMessage : null
  const metadata = {
    duration: row.totalDurationMs ?? 0,
    startTime: row.startedAt.toISOString(),
    endTime: row.endedAt.toISOString(),
    ...(hasResponseBlock ? { hasResponseBlock } : {}),
    ...(queuedExecution ? { queuedExecution } : {}),
  } as ExecutionResult['metadata'] & { queuedExecution?: Record<string, unknown> }
  const result: ExecutionResult & { traceSpans?: unknown[] } = {
    success: !failed,
    output: isRecord(executionData.finalOutput) ? executionData.finalOutput : {},
    ...(failureReason ? { error: failureReason } : {}),
    ...(traceSpans.length > 0 ? { traceSpans } : {}),
    logs: [],
    metadata,
  }

  return {
    status: failed ? 'failed' : 'completed',
    result,
    failureReason,
  }
}

function findTerminalEvent(entries: WorkflowExecutionEventEntry[]) {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]
    if (entry?.event.type === 'execution:started') return null
    if (entry && isTerminalWorkflowExecutionEvent(entry.event)) {
      return entry.event
    }
  }
  return null
}

async function readBufferedEvents(params: {
  pendingExecutionId: string
  afterEventId: number
}): Promise<WorkflowExecutionEventEntry[]> {
  const redis = getRedisClient()
  if (!redis) {
    if (!canUseMemoryBuffer()) return []
    pruneExpiredMemoryStreams()
    const stream = memoryStreams.get(params.pendingExecutionId)
    if (!stream) return []
    touchMemoryStream(stream)
    return stream.events.filter((entry) => entry.eventId > params.afterEventId)
  }

  const raw = await redis.zrangebyscore(
    eventsKey(params.pendingExecutionId),
    params.afterEventId + 1,
    '+inf'
  )
  return raw
    .map(parseEventEntry)
    .filter((entry): entry is WorkflowExecutionEventEntry => Boolean(entry))
}

export function createWorkflowExecutionEventWriter(params: {
  pendingExecutionId: string
  workflowId: string
}) {
  let writeChain = Promise.resolve()

  const write = async (
    input: WorkflowExecutionEventInput
  ): Promise<WorkflowExecutionEventEntry> => {
    const task = writeChain.then(async () => {
      const redis = getRedisClient()
      if (!redis) {
        if (!canUseMemoryBuffer()) {
          throw new Error('Workflow execution event buffer is unavailable')
        }
        const stream = getMemoryStream(params.pendingExecutionId)
        const entry = createEventEntry({
          eventId: stream.nextEventId++,
          pendingExecutionId: params.pendingExecutionId,
          workflowId: params.workflowId,
          input,
        })
        stream.events.push(entry)
        if (stream.events.length > BUFFER_EVENT_LIMIT) {
          stream.events = stream.events.slice(-BUFFER_EVENT_LIMIT)
        }
        touchMemoryStream(stream)
        return entry
      }

      const eventId = await redis.incr(sequenceKey(params.pendingExecutionId))
      const entry = createEventEntry({
        eventId,
        pendingExecutionId: params.pendingExecutionId,
        workflowId: params.workflowId,
        input,
      })
      const key = eventsKey(params.pendingExecutionId)
      await redis
        .multi()
        .zadd(key, eventId, JSON.stringify(entry))
        .expire(key, BUFFER_TTL_SECONDS)
        .expire(sequenceKey(params.pendingExecutionId), BUFFER_TTL_SECONDS)
        .zremrangebyrank(key, 0, -BUFFER_EVENT_LIMIT - 1)
        .exec()

      return entry
    })

    writeChain = task.then(
      () => undefined,
      () => undefined
    )
    return task
  }

  return { write }
}

async function hasPendingWorkflowDescendants(executionId: string) {
  const { childPendingWorkflowScope } = await import('./pending-execution')
  const { readWorkflowCheckpointChildren } = await import(
    '@/lib/workflows/human-in-the-loop/service'
  )
  const { workflowExecutionOwnerScope } = await import(
    '@/lib/workflows/queued-execution-cancellation'
  )
  return db.transaction(
    async (tx) => {
      const executions = new Map<string, SQL | undefined>([[executionId, undefined]])
      for (const [id, ownerScope] of executions) {
        const [owner] = await tx
          .select({ id: pendingExecution.id })
          .from(pendingExecution)
          .where(or(childPendingWorkflowScope({ executionId: id }), ownerScope))
          .limit(1)
        if (owner) return true
        // A finished child can wake the parent before its continuation owner retires.
        for (const child of await readWorkflowCheckpointChildren(id, true, tx)) {
          if (!executions.has(child.id))
            executions.set(
              child.id,
              workflowExecutionOwnerScope({ ...child, pendingExecutionId: child.id })
            )
        }
      }
      return false
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  )
}

export async function readWorkflowExecutionLog(executionId: string, workflowId: string) {
  const [row] = await db
    .select({
      executionId: workflowExecutionLogs.executionId,
      workflowId: workflowExecutionLogs.workflowId,
      workspaceId: workflowExecutionLogs.workspaceId,
      level: workflowExecutionLogs.level,
      startedAt: workflowExecutionLogs.startedAt,
      endedAt: workflowExecutionLogs.endedAt,
      totalDurationMs: workflowExecutionLogs.totalDurationMs,
      executionData: workflowExecutionLogs.executionData,
      hasOtherWorkflowOwners: sql<boolean>`${workflowExecutionLogs.endedAt} is not null and
        exists (select 1 from ${pendingExecution}
          where ${pendingExecution.executionType} = ${'workflow'} and ${pendingExecution.id} <> ${executionId})`,
    })
    .from(workflowExecutionLogs)
    .where(
      and(
        eq(workflowExecutionLogs.executionId, executionId),
        eq(sql<string>`${workflowExecutionLogs.workflowSummary}->>'id'`, workflowId)
      )
    )
    .limit(1)
  if (!row) return
  const checkpoint = isRecord(row.executionData) ? row.executionData.checkpoint : undefined
  const requiresObservation =
    (row.hasOtherWorkflowOwners && (await hasPendingWorkflowDescendants(executionId))) ||
    (!row.endedAt &&
      row.workflowId === workflowId &&
      isRecord(checkpoint) &&
      typeof checkpoint.revision === 'number' &&
      Number.isSafeInteger(checkpoint.revision) &&
      checkpoint.revision > 0 &&
      checkpoint.activeJobId === workflowResumeJobId(executionId, checkpoint.revision))
  return { ...row, requiresObservation }
}

export async function readWorkflowExecutionEventState(params: {
  pendingExecutionId: string
  workflowId: string
  afterEventId?: number
}): Promise<WorkflowExecutionEventState | null> {
  const readEvents = async (afterEventId: number) => {
    try {
      const events = await readBufferedEvents({
        pendingExecutionId: params.pendingExecutionId,
        afterEventId,
      })
      return events.filter((entry) => entry.event.workflowId === params.workflowId)
    } catch (error) {
      logger.error('Failed to read workflow execution event buffer', {
        workflowId: params.workflowId,
        executionId: params.pendingExecutionId,
        error,
      })
      return []
    }
  }

  const [events, logRow] = await Promise.all([
    readEvents(params.afterEventId ?? 0),
    readWorkflowExecutionLog(params.pendingExecutionId, params.workflowId),
  ])
  if (logRow?.requiresObservation)
    return {
      status: 'processing',
      result: null,
      failureReason: null,
      events:
        params.afterEventId === undefined
          ? []
          : events.filter(({ event }) => !isTerminalWorkflowExecutionEvent(event)),
    }
  // Durable state owns status: delayed pauses and post-completion failures cannot
  // override a resumed or finished execution. Streams reconstruct its final event.
  const logData = isRecord(logRow?.executionData) ? logRow.executionData : {}
  const pause = isRecord(logData.pause) && !logRow?.endedAt ? logData.pause : null
  const visibleEvents = events.filter(({ event }) => {
    if (logRow?.endedAt) return !isTerminalWorkflowExecutionEvent(event)
    if (pause && isTerminalWorkflowExecutionEvent(event))
      return (
        event.type === 'execution:paused' && event.data.result.output.revision === pause.revision
      )
    return event.type !== 'execution:paused' || !logRow
  })
  if (!logRow?.endedAt && !pause) {
    if (
      visibleEvents.some(
        ({ event }) => event.type === 'execution:completed' || event.type === 'execution:paused'
      )
    )
      throw new Error('Completed workflow result has no durable execution log')
    const terminalEvent = findTerminalEvent(visibleEvents)
    if (
      terminalEvent?.type === 'execution:error' ||
      terminalEvent?.type === 'execution:cancelled'
    ) {
      return {
        status: 'failed',
        result: terminalEvent.data.result,
        failureReason:
          terminalEvent.type === 'execution:cancelled'
            ? 'Workflow execution was cancelled'
            : terminalEvent.data.error,
        events: params.afterEventId === undefined ? [] : visibleEvents,
      }
    }
  }
  if (logRow) {
    return {
      ...createWorkflowExecutionResultFromLog(logRow),
      events: params.afterEventId === undefined ? [] : visibleEvents,
    }
  }

  const [pendingRow] = await db
    .select({
      status: pendingExecution.status,
    })
    .from(pendingExecution)
    .where(
      and(
        eq(pendingExecution.id, params.pendingExecutionId),
        eq(pendingExecution.workflowId, params.workflowId),
        eq(pendingExecution.executionType, 'workflow')
      )
    )
    .limit(1)

  if (pendingRow) {
    return {
      status: pendingRow.status,
      result: null,
      failureReason: null,
      events: params.afterEventId === undefined ? [] : events,
    }
  }

  return events.length > 0
    ? {
        status: 'processing' as const,
        result: null,
        failureReason: null,
        events: params.afterEventId === undefined ? [] : events,
      }
    : null
}
