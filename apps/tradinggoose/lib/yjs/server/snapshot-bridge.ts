import { randomUUID } from 'crypto'
import {
  buildEntityListDescriptor,
  buildYjsTransportEnvelope,
  serializeYjsTransportEnvelope,
} from '@/lib/copilot/review-sessions/identity'
import {
  INTERNAL_YJS_ACTOR_HEADER,
  INTERNAL_YJS_DEADLINE_HEADER,
  INTERNAL_YJS_REQUEST_ID_HEADER,
  type ReviewEntityKind,
  type ReviewTargetDescriptor,
} from '@/lib/copilot/review-sessions/types'
import { StructuredServerToolError } from '@/lib/copilot/server-tool-errors'
import { env, getInternalRealtimeUrl } from '@/lib/env'
import { createLogger } from '@/lib/logs/console/logger'
import type { SavedEntityIdentityMutation } from '@/lib/saved-entities/identity'
import { type SavedEntityKind, SavedEntityRealtimeRequiredError } from '@/lib/yjs/entity-state'
import {
  createRealtimeMutation,
  inspectRealtimeMutation,
  REALTIME_MUTATION_RECEIPT_SUFFIX,
  type RealtimeMutation,
} from '@/lib/yjs/server/mutation-idempotency'
import {
  runYjsRevocationTransaction,
  type YjsRevocationTarget,
  type YjsRevocationTransaction,
} from '@/lib/yjs/server/revocation-fence'
import type { WorkflowSnapshot } from '@/lib/yjs/workflow-session'
import {
  type DashboardLayoutProjectionContent,
  normalizeDashboardLayoutProjection,
} from '@/widgets/layout-document'
import type { WidgetConfigMutationPatch } from '@/widgets/widget-mutations'

const logger = createLogger('YjsSnapshotBridge')
const DRAIN_ATTEMPTS = 3
const SOCKET_SERVER_READ_TIMEOUT_MS = 5_000
const SOCKET_SERVER_RETRY_BACKOFF_BASE_MS = 250
const TRANSIENT_CONFLICT_ATTEMPTS = 3
const SAVED_ENTITY_RESPONSE_DEADLINE_MS = 40_000
const DASHBOARD_RESPONSE_DEADLINE_MS = 70_000
const REPLAY_RESERVE_MS = 5_000

interface YjsSnapshotResponse {
  snapshotBase64: string
  descriptor: ReviewTargetDescriptor
}

export type WorkflowPatch = {
  expectedReviewBaseStateHash?: string
  workflowState?: WorkflowSnapshot
  variables?: Record<string, any>
}

export class SocketServerBridgeError extends Error {
  status: number
  body: string

  constructor(status: number, body: string) {
    super(readSocketServerErrorMessage(status, body))
    this.name = 'SocketServerBridgeError'
    this.status = status
    this.body = body
  }
}

function readSocketServerErrorMessage(status: number, body: string): string {
  if (!body) return `Socket server bridge failed: ${status}`
  try {
    const error = (JSON.parse(body) as { error?: unknown }).error
    return typeof error === 'string' && error ? error : body
  } catch {
    return body
  }
}

function getInternalSecret(): string {
  const secret = env.INTERNAL_API_SECRET
  if (!secret) {
    throw new Error('INTERNAL_API_SECRET is not configured')
  }
  return secret
}

async function fetchFromSocketServer<T = Response>(
  url: URL,
  init: RequestInit,
  timeoutMs?: number,
  attempts: number | 'until-confirmed' = 1,
  decode?: (response: Response) => Promise<T>,
  mutation?: RealtimeMutation
): Promise<T> {
  const headers = new Headers(init.headers)
  headers.set('x-internal-secret', getInternalSecret())
  const commitDeadline = mutation && timeoutMs !== undefined ? mutation.deadlineAt : null
  const responseDeadline = commitDeadline ? commitDeadline + REPLAY_RESERVE_MS : null

  for (let attempt = 1; ; attempt++) {
    try {
      const attemptDeadline =
        commitDeadline && Date.now() < commitDeadline ? commitDeadline : responseDeadline
      const requestTimeout =
        attemptDeadline === null
          ? timeoutMs
          : Math.min(timeoutMs ?? Number.POSITIVE_INFINITY, attemptDeadline - Date.now())
      const response = await fetch(url.toString(), {
        ...init,
        headers,
        signal:
          requestTimeout === undefined
            ? undefined
            : AbortSignal.timeout(Math.max(1, requestTimeout)),
      })

      if (!response.ok) {
        const body = await response.text().catch(() => '')
        throw new SocketServerBridgeError(response.status, body)
      }

      return decode ? await decode(response) : (response as T)
    } catch (error) {
      // Only an explicit admission refusal permits resubmitting a write.
      if (mutation && !(error instanceof SocketServerBridgeError && error.status === 425))
        throw error
      let backoffMs = SOCKET_SERVER_RETRY_BACKOFF_BASE_MS * 2 ** (attempt - 1)
      if (attempts === 'until-confirmed') {
        backoffMs = Math.min(backoffMs, 5_000)
      } else {
        const attemptLimit =
          error instanceof SocketServerBridgeError && error.status === 425
            ? Math.max(attempts, TRANSIENT_CONFLICT_ATTEMPTS)
            : attempts
        const canRetry =
          (responseDeadline === null
            ? attempt < attemptLimit
            : Date.now() + backoffMs < responseDeadline) &&
          !(
            error instanceof SocketServerBridgeError &&
            error.status < 500 &&
            ![408, 425, 429].includes(error.status)
          )
        if (!canRetry) throw error
        if (mutation && (await inspectRealtimeMutation(mutation).catch(() => null)) !== null)
          throw error
      }
      await new Promise((resolve) => setTimeout(resolve, backoffMs))
    }
  }
}

async function postJsonToSocketServer<T = unknown>(
  path: string,
  body: unknown,
  actorUserId: string | null,
  options?: {
    timeoutMs?: number
    attempts?: number
    restoreReceipt?: (value: unknown) => T
  }
): Promise<T> {
  const url = new URL(path, getInternalRealtimeUrl())
  const mutation =
    actorUserId !== null
      ? createRealtimeMutation({
          requestId: randomUUID(),
          deadline: String(
            Date.now() +
              (options?.timeoutMs ?? SAVED_ENTITY_RESPONSE_DEADLINE_MS) -
              REPLAY_RESERVE_MS
          ),
          method: 'POST',
          pathname: url.pathname,
          actorUserId,
          body,
        })
      : undefined
  const headers = new Headers({ 'Content-Type': 'application/json' })
  if (actorUserId) headers.set(INTERNAL_YJS_ACTOR_HEADER, actorUserId)
  if (mutation) {
    headers.set(INTERNAL_YJS_REQUEST_ID_HEADER, mutation.requestId)
    headers.set(INTERNAL_YJS_DEADLINE_HEADER, String(mutation.deadlineAt))
  }
  const request = { method: 'POST', headers, body: JSON.stringify(body) }
  try {
    return await fetchFromSocketServer(
      url,
      request,
      options?.timeoutMs,
      options?.attempts,
      async (response) => {
        const result = await response.json()
        if (mutation && result?.success !== true)
          throw new SocketServerBridgeError(502, 'Socket server write not committed')
        return result as T
      },
      mutation
    )
  } catch (error) {
    // Realtime authenticates the original write before admitting it to the document queue.
    if (!mutation || (error instanceof SocketServerBridgeError && error.status === 401)) throw error
    // Re-enter the same document queue to confirm drainage without re-executing the edit.
    url.pathname += REALTIME_MUTATION_RECEIPT_SUFFIX
    const receipt = await fetchFromSocketServer(
      url,
      request,
      SOCKET_SERVER_READ_TIMEOUT_MS,
      'until-confirmed',
      async (response) => {
        const confirmation = await response.json()
        if (
          confirmation?.requestId !== mutation.requestId ||
          typeof confirmation.receipt !== 'string'
        )
          throw new Error('Invalid realtime mutation confirmation')
        return confirmation.receipt as string
      }
    )
    const result = JSON.parse(receipt)
    if (result?.success === false) {
      if (result.response)
        throw new SocketServerBridgeError(
          result.response.status,
          JSON.stringify(result.response.body)
        )
      throw error
    }
    if (options?.restoreReceipt) return options.restoreReceipt(result)
    if (result?.success !== true) throw new Error('Invalid realtime mutation result')
    return result as T
  }
}

export async function getYjsSnapshot(
  sessionId: string,
  params?: Record<string, string>
): Promise<YjsSnapshotResponse> {
  const url = new URL(
    `/internal/yjs/sessions/${encodeURIComponent(sessionId)}/snapshot`,
    getInternalRealtimeUrl()
  )
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, value)
    }
  }

  return fetchFromSocketServer(
    url,
    { method: 'GET' },
    SOCKET_SERVER_READ_TIMEOUT_MS,
    3,
    (response) => response.json() as Promise<YjsSnapshotResponse>
  )
}

export async function applyWorkflowPatchInSocketServer(
  workflowId: string,
  actorUserId: string,
  patch: WorkflowPatch
): Promise<void> {
  await postJsonToSocketServer(
    `/internal/yjs/workflows/${encodeURIComponent(workflowId)}/apply-state`,
    patch,
    actorUserId
  ).catch(rethrowStructuredBridgeError)
}

export async function applyEntityStateInSocketServer(
  entityId: string,
  entityKind: Exclude<SavedEntityKind, 'dashboard_layout'>,
  workspaceId: string,
  actorUserId: string,
  fields: Record<string, unknown>,
  options?: {
    expectedReviewBaseStateHash?: string
    identity?: SavedEntityIdentityMutation
  }
): Promise<Record<string, unknown>> {
  try {
    const response = await postJsonToSocketServer<{
      fields?: unknown
    }>(
      `/internal/yjs/entities/${encodeURIComponent(entityId)}/apply-state`,
      {
        entityKind,
        workspaceId,
        fields,
        ...(options?.expectedReviewBaseStateHash
          ? { expectedReviewBaseStateHash: options.expectedReviewBaseStateHash }
          : {}),
        ...(options?.identity ? { identity: options.identity } : {}),
      },
      actorUserId,
      {
        timeoutMs: SAVED_ENTITY_RESPONSE_DEADLINE_MS,
        restoreReceipt: (fields) => ({ success: true, fields }),
      }
    )
    if (!response.fields || typeof response.fields !== 'object' || Array.isArray(response.fields)) {
      throw new SocketServerBridgeError(502, 'Socket server returned malformed entity fields')
    }
    return response.fields as Record<string, unknown>
  } catch (error) {
    rethrowStructuredBridgeError(error)
  }
}

function rethrowStructuredBridgeError(error: unknown): never {
  if (error instanceof SocketServerBridgeError) {
    try {
      const body = JSON.parse(error.body) as {
        error?: unknown
        code?: unknown
        hint?: unknown
        retryable?: unknown
        issues?: Array<{ path: string; message: string }>
      }
      if (typeof body.error === 'string' && typeof body.code === 'string') {
        throw new StructuredServerToolError({
          status: error.status,
          body: {
            error: body.error,
            code: body.code,
            ...(typeof body.hint === 'string' ? { hint: body.hint } : {}),
            ...(typeof body.retryable === 'boolean' ? { retryable: body.retryable } : {}),
            ...(Array.isArray(body.issues) ? { issues: body.issues } : {}),
          },
        })
      }
    } catch (parsedError) {
      if (parsedError instanceof StructuredServerToolError) throw parsedError
    }
  }
  throw error
}

async function applyDashboardEditInSocketServer(
  entityId: string,
  actorUserId: string,
  body: Record<string, unknown>
): Promise<DashboardLayoutProjectionContent> {
  try {
    const response = await postJsonToSocketServer<{
      content?: unknown
    }>(`/internal/yjs/dashboard-layouts/${encodeURIComponent(entityId)}/edit`, body, actorUserId, {
      timeoutMs: DASHBOARD_RESPONSE_DEADLINE_MS,
      restoreReceipt: (content) => ({ success: true, content }),
    })
    if (!response.content) {
      throw new SocketServerBridgeError(502, 'Socket server returned malformed dashboard content')
    }
    return normalizeDashboardLayoutProjection(response.content)
  } catch (error) {
    rethrowStructuredBridgeError(error)
  }
}

export function applyDashboardLayoutEditInSocketServer(input: {
  entityId: string
  workspaceId: string
  ownerUserId: string
  entityDocument: string
  removedPanelIds: string[]
  expectedReviewBaseStateHash: string
}): Promise<DashboardLayoutProjectionContent> {
  return applyDashboardEditInSocketServer(input.entityId, input.ownerUserId, {
    mutation: 'layout',
    workspaceId: input.workspaceId,
    ownerUserId: input.ownerUserId,
    entityDocument: input.entityDocument,
    removedPanelIds: input.removedPanelIds,
    expectedReviewBaseStateHash: input.expectedReviewBaseStateHash,
  })
}

export function applyDashboardWidgetEditInSocketServer(input: {
  entityId: string
  workspaceId: string
  ownerUserId: string
  panelId: string
  patch: Pick<WidgetConfigMutationPatch, 'params' | 'colorPair'>
  expectedReviewBaseStateHash: string
}): Promise<DashboardLayoutProjectionContent> {
  return applyDashboardEditInSocketServer(input.entityId, input.ownerUserId, {
    mutation: 'widget',
    workspaceId: input.workspaceId,
    ownerUserId: input.ownerUserId,
    panelId: input.panelId,
    patch: input.patch,
    expectedReviewBaseStateHash: input.expectedReviewBaseStateHash,
  })
}

export function applyDashboardStructureMutationInSocketServer(input: {
  entityId: string
  workspaceId: string
  ownerUserId: string
  mutation: unknown
}): Promise<void> {
  return postJsonToSocketServer(
    `/internal/yjs/dashboard-layouts/${encodeURIComponent(input.entityId)}/edit`,
    {
      mutation: 'structure',
      workspaceId: input.workspaceId,
      ownerUserId: input.ownerUserId,
      structure: input.mutation,
    },
    input.ownerUserId,
    {
      timeoutMs: DASHBOARD_RESPONSE_DEADLINE_MS,
      restoreReceipt: () => undefined,
    }
  )
    .then(() => undefined)
    .catch(rethrowStructuredBridgeError)
}

/**
 * Converge the live entity-list projection after a committed membership
 * mutation. The DB rows are canonical and the list doc is a disposable
 * projection, so this never rejects: a mutation's success must not depend on
 * projection fan-out. A later reader admission reseeds a failed projection
 * without disrupting the live document already held by other readers.
 */
export async function refreshEntityListSession(
  entityKind: ReviewEntityKind,
  workspaceId: string,
  ownerUserId?: string | null
): Promise<void> {
  const descriptor = buildEntityListDescriptor(entityKind, workspaceId, { ownerUserId })
  const params = new URLSearchParams(
    serializeYjsTransportEnvelope(buildYjsTransportEnvelope(descriptor))
  )
  try {
    await postJsonToSocketServer(
      `/internal/yjs/sessions/${encodeURIComponent(descriptor.yjsSessionId)}/members?${params}`,
      {},
      null,
      { timeoutMs: 10_000, attempts: 3 }
    )
  } catch (error) {
    logger.warn('Failed to refresh entity-list projection', { entityKind, workspaceId, error })
  }
}

export function runYjsDrainFencedTransaction<T>(
  target: YjsRevocationTarget,
  mutate: (tx: YjsRevocationTransaction) => Promise<T>,
  tx?: YjsRevocationTransaction
): Promise<T> {
  return runYjsRevocationTransaction(
    target,
    async (normalized) => {
      try {
        await postJsonToSocketServer('/internal/yjs/session-drains', normalized, null, {
          timeoutMs: 10_000,
          attempts: DRAIN_ATTEMPTS,
        })
      } catch (error) {
        if (error instanceof SocketServerBridgeError && error.status < 500) throw error
        throw new SavedEntityRealtimeRequiredError()
      }
    },
    mutate,
    tx ? { tx } : undefined
  )
}
