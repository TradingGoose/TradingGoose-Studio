import { isRunFenceConflictError } from '@mastra/core/storage'
import { after } from 'next/server'
import { verifyCopilotWorkerToken } from '@/lib/auth/internal-token'
import { copilotFailure } from '@/lib/copilot/agent/errors'
import { trackCopilotWork } from '@/lib/copilot/agent/lifecycle'
import {
  CopilotWorkerRequestSchema,
  CopilotWorkerToolInputSchema,
} from '@/lib/copilot/agent/worker-contract'
import { handleCopilotWorkerOperation } from '@/lib/copilot/agent/worker-server'
import { NativeTargetError } from '@/lib/copilot/native/errors'
import { encodeSSE, SSE_HEADERS } from '@/lib/utils'

function trackWorkerResponse<T>(operation: Promise<T>): Promise<T> {
  const settled = Promise.allSettled([operation])
  const finished = new Promise<void>((resolve) => {
    after(async () => {
      // A disconnect can close the response while Studio is still running the operation.
      await settled
      resolve()
    })
  })
  trackCopilotWork(finished)
  return operation
}

function failureStatus(error: unknown) {
  if (isRunFenceConflictError(error)) return 409
  if (error instanceof NativeTargetError) return error.status
  return error instanceof Error && error.name === 'ZodError' ? 422 : 503
}

export async function POST(request: Request) {
  try {
    const token = request.headers.get('authorization')?.match(/^Bearer (.+)$/)?.[1]
    const rawBody = await request.text()
    const authenticated = token ? await verifyCopilotWorkerToken(token, rawBody) : undefined
    if (!authenticated) throw new NativeTargetError('Internal Copilot authentication required', 401)
    const body = CopilotWorkerRequestSchema.parse(JSON.parse(rawBody))
    if ((body.operation === 'prepare' || body.operation === 'finalize') !== Boolean(body.job))
      throw new NativeTargetError(
        'The original job is required only for preparation and finalization',
        422
      )
    const identity = body.identity
    if (
      identity.actorUserId !== authenticated.actorUserId ||
      identity.workspaceId !== authenticated.workspaceId ||
      identity.threadId !== authenticated.threadId ||
      identity.runId !== authenticated.runId ||
      identity.jobId !== authenticated.jobId
    )
      throw new NativeTargetError('Copilot worker scope has changed', 403)
    if (
      body.job &&
      (body.job.actorUserId !== identity.actorUserId ||
        body.job.request.workspaceId !== identity.workspaceId ||
        body.job.jobId !== identity.jobId ||
        body.job.threadId !== identity.threadId ||
        body.job.runId !== identity.runId)
    )
      throw new NativeTargetError('Copilot job belongs to another scope', 403)
    if (body.operation === 'tool' || body.operation === 'prepare') {
      const input =
        body.operation === 'tool' ? CopilotWorkerToolInputSchema.parse(body.input) : body.input
      const connection = new AbortController()
      const signal = AbortSignal.any([request.signal, connection.signal])
      const heartbeat = new TextEncoder().encode(': keepalive\n\n')
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(heartbeat)
          const timer = setInterval(() => {
            if (!signal.aborted) controller.enqueue(heartbeat)
          }, 25_000)
          const clear = () => clearInterval(timer)
          signal.addEventListener('abort', clear, { once: true })
          if (signal.aborted) clear()
          const send = (frame: unknown) => {
            if (signal.aborted) return
            const bytes = encodeSSE(frame)
            // Let the HTTP writer drain the payload before sending the SSE blank line.
            controller.enqueue(bytes.subarray(0, -2))
            controller.enqueue(bytes.subarray(-2))
          }
          const operation = handleCopilotWorkerOperation(
            body.job ?? authenticated,
            body.operation,
            input as never,
            signal
          )
            .then((frame) => send(body.operation === 'prepare' ? { result: frame } : frame))
            .catch((error) => {
              const failure = copilotFailure(error)
              send({
                failure: failure.error.message,
                code: failure.error.code,
                status: failureStatus(error),
              })
            })
            .finally(() => {
              clear()
              signal.removeEventListener('abort', clear)
              if (!connection.signal.aborted) controller.close()
            })
          trackWorkerResponse(operation)
        },
        cancel(reason) {
          connection.abort(reason)
        },
      })
      return new Response(stream, {
        headers: { ...SSE_HEADERS, 'Cache-Control': 'no-store, no-transform' },
      })
    }
    const result = await trackWorkerResponse(
      handleCopilotWorkerOperation(
        body.job ?? authenticated,
        body.operation,
        body.input as never,
        request.signal
      )
    )
    return Response.json({ result: result ?? null }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (error) {
    return Response.json(copilotFailure(error), {
      status: failureStatus(error),
      headers: { 'Cache-Control': 'no-store' },
    })
  }
}
