import { createHash } from 'node:crypto'
import type { MastraDBMessage } from '@mastra/core/agent/message-list'
import type { ChunkType } from '@mastra/core/stream'
import { streams } from '@trigger.dev/sdk'
import type {
  CopilotOutputEvent,
  CopilotThreadEvent,
  Json,
  Scope,
} from '@/lib/copilot/native/contract'
import { NativeTargetError } from '@/lib/copilot/native/errors'
import { nativeConversationIdentity } from '@/lib/copilot/native/identity'
import { isToolId, ToolArgSchemas } from '@/lib/copilot/registry'
import { type NativeHistoryMessage, projectNativeMessage } from '@/lib/mastra/messages'
import { getAgentMemory, getNativeBlobStore } from '@/lib/mastra/runtime'
import { readCopilotJob, saveCopilotJob } from './ownership'

export type CopilotStreamEvent =
  | Extract<CopilotThreadEvent, { type: 'thread.started' }>
  | {
      type: 'thread.output'
      runId: string
      event: Exclude<CopilotOutputEvent, { type: 'tool.display' | 'tool.result' }>
    }
  | { type: 'thread.replay'; jobId: string; hash: string }
export const copilotOutput = streams.define<CopilotStreamEvent>({ id: 'copilot-output' })
export const copilotStop = streams.input<{ runId: string }>({ id: 'copilot-stop' })
export const HISTORY_PAGE_SIZE = 40

export async function saveCopilotReplay(
  scope: Scope,
  threadId: string,
  jobId: string,
  event: Exclude<CopilotThreadEvent, { type: 'thread.status' }>
) {
  const job = await readCopilotJob(scope, threadId)
  if (job?.id !== jobId) throw new NativeTargetError('This Copilot turn has changed', 409)
  // Scope content hashes to one job/event so cleanup never removes another job's payload.
  const content = JSON.stringify({
    ...nativeConversationIdentity(scope),
    threadId,
    jobId,
    index: job.replay?.length ?? 0,
    event,
  })
  const hash = createHash('sha256').update(content).digest('hex')
  const blobs = await getNativeBlobStore()
  await blobs.put({ hash, content, size: Buffer.byteLength(content), createdAt: new Date() })
  try {
    await saveCopilotJob(scope, threadId, jobId, { replay: [...(job.replay ?? []), hash] })
  } catch (error) {
    await blobs.delete(hash)
    throw error
  }
  return { type: 'thread.replay', jobId, hash } as const
}

export function publicCopilotMessage(message: NativeHistoryMessage): NativeHistoryMessage {
  // Public pending calls and previews are projected from the authorized snapshot.
  return {
    ...message,
    parts: message.parts.filter(
      (part) => part.type !== 'data-tool-call-suspended' && part.type !== 'data-tool-call-approval'
    ),
  }
}

export function projectHistoryPage(messages: MastraDBMessage[], hasMore: boolean) {
  return {
    items: messages.map((message) => publicCopilotMessage(projectNativeMessage(message))),
    hasMore,
  }
}

export async function readCopilotHistoryPage(
  scope: Scope,
  threadId: string,
  cursor?: { through?: string; page: number }
) {
  const result = await (await getAgentMemory()).recall({
    threadId,
    resourceId: nativeConversationIdentity(scope).resourceId,
    page: cursor?.page ?? 0,
    perPage: HISTORY_PAGE_SIZE,
    includeTotal: false,
    orderBy: { field: 'createdAt', direction: 'DESC' },
    ...(cursor?.through && { filter: { dateRange: { end: new Date(cursor.through) } } }),
  })
  return projectHistoryPage(
    result.messages.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()),
    result.hasMore
  )
}

export function projectCopilotChunk<T>(
  part: ChunkType<T>
): Exclude<CopilotThreadEvent, { type: 'thread.history' | 'thread.status' }> | undefined {
  if (
    part.type === 'start' ||
    (part.type === 'step-start' && typeof part.payload.messageId === 'string')
  ) {
    if (typeof part.payload.messageId !== 'string')
      throw new Error('Native response is missing its assistant message ID')
    return { type: 'thread.started', runId: part.runId, messageId: part.payload.messageId }
  }
  const event = projectOutput(part)
  if (event) return { type: 'thread.output', runId: part.runId, event }
}

/** Both the initial response and reconnects project the same native model events. */
function projectOutput<T>(part: ChunkType<T>): CopilotOutputEvent | undefined {
  if (part.type === 'text-delta' || part.type === 'reasoning-delta')
    return {
      type: part.type === 'text-delta' ? 'text.delta' : 'reasoning.delta',
      text: part.payload.text,
    }
  if (part.type === 'tool-call') {
    const args = isToolId(part.payload.toolName)
      ? ToolArgSchemas[part.payload.toolName].safeParse(part.payload.args)
      : undefined
    return {
      type: 'tool.display',
      toolCallId: part.payload.toolCallId,
      toolName: part.payload.toolName,
      ...(args?.success ? { args: args.data } : {}),
    }
  }
  if (part.type === 'tool-result')
    return {
      type: 'tool.result',
      toolCallId: part.payload.toolCallId,
      toolName: part.payload.toolName,
      result: part.payload.isError
        ? { error: 'This Studio tool did not complete successfully' }
        : (part.payload.result as Json),
      ...(part.payload.isError ? { isError: true } : {}),
    }
  if (part.type === 'tool-error' || part.type === 'tool-output-denied')
    return {
      type: 'tool.result',
      toolCallId: part.payload.toolCallId,
      toolName: part.payload.toolName,
      result: {
        error:
          part.type === 'tool-error'
            ? 'This Studio tool did not complete successfully'
            : 'This tool call was declined',
      },
      ...(part.type === 'tool-error' ? { isError: true } : { denied: true }),
    }
}
