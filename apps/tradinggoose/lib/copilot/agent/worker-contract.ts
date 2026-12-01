import type { RunFence } from '@mastra/core/storage'
import type { LanguageModelUsage } from '@mastra/core/stream'
import { z } from 'zod'
import { ChatContextSchema } from '@/lib/copilot/chat-context-schema'
import {
  CopilotRequestSchema,
  TargetSchema,
  ToolContextSchema,
  WorkflowObservationSchema,
} from '@/lib/copilot/native/contract'
import type { ServerPending } from '@/lib/copilot/native/target'
import type { processContextsServer } from '@/lib/copilot/process-contents'
import type { NativeCost } from '@/lib/mastra/usage'
import type { CopilotRun } from './ownership'

export const COPILOT_CANCELLATION_POLL_INTERVAL = 500

export const CopilotSuspendSchema = z.object({
  studioDispatch: z.literal(true).optional(),
  originalArgs: z.record(z.string(), z.json()),
  preview: z.record(z.string(), z.json()).optional(),
  reviewBaseStateHash: z.string().min(1).optional(),
})
const CopilotWorkerToolResultSchema = z.union([
  z.object({ result: z.unknown() }).strict(),
  z.object({ suspend: CopilotSuspendSchema }).strict(),
  z.object({ error: z.string().min(1) }).strict(),
])

const [messageCommand, ...otherCommands] = CopilotRequestSchema.options

export const CopilotJobSchema = z.object({
  // Input is already committed to native memory; jobs carry only its message identity.
  request: z.discriminatedUnion('command', [
    messageCommand.omit({ input: true }),
    ...otherCommands,
  ]),
  actorUserId: z.string().min(1),
  toolContexts: z.array(ToolContextSchema),
  threadId: z.string().min(1),
  runId: z.string().min(1),
  jobId: z.string().min(1),
  messageId: z.string().min(1).optional(),
})
export type CopilotJob = z.infer<typeof CopilotJobSchema>
export const CopilotRunFenceSchema = z.object({
  runId: z.string().min(1),
  ownerId: z.string().min(1),
  generation: z.number().int().nonnegative(),
})
export const CopilotWorkerToolInputSchema = z
  .object({
    target: TargetSchema,
    fence: CopilotRunFenceSchema.strict(),
    stage: z.enum(['studio', 'result']),
    admission: z
      .discriminatedUnion('command', [
        CopilotRequestSchema.options[1],
        CopilotRequestSchema.options[2],
        CopilotRequestSchema.options[3],
        CopilotRequestSchema.options[4],
      ])
      .optional(),
  })
  .strict()
export type CopilotWorkerToolInput = z.infer<typeof CopilotWorkerToolInputSchema>
const StudioOperationFailureSchema = z
  .object({ failure: z.string().min(1), status: z.number().int(), code: z.string().optional() })
  .strict()
export const StudioToolFrameSchema = z.union([
  z
    .object({ generation: z.number().int().positive(), response: CopilotWorkerToolResultSchema })
    .strict(),
  z
    .object({
      generation: z.number().int().positive(),
      observe: WorkflowObservationSchema.shape.handle,
    })
    .strict(),
  StudioOperationFailureSchema,
])
type StudioToolHandback = Exclude<z.infer<typeof StudioToolFrameSchema>, { failure: string }>
export type CopilotWorkerToolResult = z.infer<typeof CopilotWorkerToolResultSchema>
export interface CopilotWorkerPrepared {
  run: CopilotRun
  pending?: ServerPending
  contexts: Awaited<ReturnType<typeof processContextsServer>>
  model: import('@/lib/mastra/connections').NativeModelConnection
}
const CopilotWorkerPreparedSchema = z.object({
  run: z.object({
    runId: z.string().min(1),
    threadId: z.string().min(1),
    scope: z.object({ actorUserId: z.string().min(1), workspaceId: z.string().min(1).nullable() }),
    model: messageCommand.shape.model,
    reasoning: messageCommand.shape.reasoning,
    accessLevel: messageCommand.shape.accessLevel.unwrap(),
    toolContext: ToolContextSchema.optional(),
    toolContexts: z.array(ToolContextSchema).optional(),
  }),
  pending: z
    .object({
      target: TargetSchema,
      stage: z.enum(['approval', 'result']),
      originalArgs: z.record(z.string(), z.json()),
      context: ToolContextSchema.optional(),
      preview: z.record(z.string(), z.json()).optional(),
      reviewBaseStateHash: z.string().optional(),
    })
    .optional(),
  contexts: z.array(
    z.object({
      type: z.enum(ChatContextSchema.options.map((context) => context.shape.kind.value)),
      tag: z.string().optional(),
      content: z.string(),
    })
  ),
  model: z.object({
    providerId: z.string().min(1),
    modelId: z.string().min(1),
    apiKey: z.string().min(1),
  }),
}) satisfies z.ZodType<CopilotWorkerPrepared>
export const StudioPrepareFrameSchema = z.union([
  z.object({ result: CopilotWorkerPreparedSchema }).strict(),
  StudioOperationFailureSchema,
])
export interface CopilotWorkerOperations {
  prepare: { input: { fence: RunFence }; output: CopilotWorkerPrepared }
  active: { input: { fence: RunFence }; output: undefined }
  cancel: { input: Record<string, never>; output: undefined }
  finalize: { input: { message: string }; output: undefined }
  tool: { input: CopilotWorkerToolInput; output: StudioToolHandback }
  'usage.allow': { input: { fence: RunFence }; output: undefined }
  'usage.record': {
    input: {
      usage: Partial<LanguageModelUsage>
      providerMetadata?: Record<string, unknown>
      attemptId: string
    }
    output: NativeCost
  }
}
export type CopilotWorkerOperation = keyof CopilotWorkerOperations
const CopilotWorkerOperationSchema = z.enum([
  'prepare',
  'active',
  'cancel',
  'finalize',
  'tool',
  'usage.allow',
  'usage.record',
])
const CopilotWorkerIdentitySchema = z
  .object({
    actorUserId: z.string().min(1),
    workspaceId: z.string().min(1).nullable(),
    threadId: z.string().min(1),
    runId: z.string().min(1),
    jobId: z.string().min(1),
  })
  .strict()
export type CopilotWorkerIdentity = z.infer<typeof CopilotWorkerIdentitySchema> & {
  model?: string
}
export function getCopilotWorkerIdentity(
  context: CopilotJob | CopilotWorkerIdentity
): CopilotWorkerIdentity {
  if (!('request' in context)) return context
  return {
    actorUserId: context.actorUserId,
    workspaceId: context.request.workspaceId,
    threadId: context.threadId,
    runId: context.runId,
    jobId: context.jobId,
  }
}
export const CopilotWorkerRequestSchema = z
  .object({
    identity: CopilotWorkerIdentitySchema,
    operation: CopilotWorkerOperationSchema,
    input: z.record(z.string(), z.json()),
    job: CopilotJobSchema.optional(),
  })
  .strict()
