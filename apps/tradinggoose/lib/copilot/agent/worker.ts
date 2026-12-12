import type { AgentExecutionOptions } from '@mastra/core/agent'
import { publishAbortRequest } from '@mastra/core/agent/durable'
import type { InputProcessor } from '@mastra/core/processors'
import { ChatContextSchema } from '@/lib/copilot/chat-context-schema'
import { COPILOT_CONTEXT_PART, type Scope, type Target } from '@/lib/copilot/native/contract'
import { CopilotRunCancelled, NativeTargetError } from '@/lib/copilot/native/errors'
import { nativeConversationIdentity } from '@/lib/copilot/native/identity'
import { getCopilotToolPolicy } from '@/lib/copilot/tool-policy'
import type { PendingExecutionPayload } from '@/lib/execution/pending-execution'
import { prepareNativeModelRequest } from '@/lib/mastra/native-request'
import { getNativeFinalText } from '@/lib/mastra/result'
import { getCopilotAgent, getMastra, getNativeMemoryStore } from '@/lib/mastra/runtime'
import { createCopilotRequestContext, getCopilotExecution } from './context'
import { copilotFailure } from './errors'
import {
  type CopilotJobState,
  type CopilotRun,
  claimCopilotThread,
  deleteCopilotRunSnapshot,
  hasPendingWorkflowReadback,
  readCopilotJob,
  saveCopilotJob,
  waitForCopilotRunRelease,
} from './ownership'
import {
  type CopilotStreamEvent,
  copilotOutput,
  copilotStop,
  projectCopilotChunk,
  readCopilotHistoryPage,
  saveCopilotReplay,
} from './stream'
import { createCopilotWorkerClient } from './worker-client'
import {
  type CopilotJob,
  CopilotJobSchema,
  CopilotSuspendSchema,
  type CopilotWorkerToolInput,
  type CopilotWorkerToolResult,
} from './worker-contract'

function isStudioDispatch(suspendPayload: unknown) {
  return CopilotSuspendSchema.parse(suspendPayload).studioDispatch === true
}

export async function finalizeCopilotExecution(
  value: PendingExecutionPayload,
  message: string,
  mode: 'trigger' | 'local' = 'trigger'
) {
  await createCopilotWorkerClient(CopilotJobSchema.parse(value), mode).call('finalize', { message })
}

export async function executeCopilotJob(
  value: PendingExecutionPayload,
  abortSignal?: AbortSignal,
  mode: 'trigger' | 'local' = 'trigger'
) {
  const job = CopilotJobSchema.parse(value)
  const cancellation = new AbortController()
  const output = streamCopilotJob(job, cancellation, abortSignal, mode)
  try {
    if (mode === 'trigger') await copilotOutput.pipe(output).waitUntilComplete()
    else
      for await (const _event of output) {
        /* Mastra delivers local output in-process. */
      }
  } catch (error) {
    cancellation.abort(error)
    throw error
  } finally {
    await output.return()
  }
}

async function* streamCopilotJob(
  job: CopilotJob,
  cancellation: AbortController,
  abortSignal: AbortSignal | undefined,
  mode: 'trigger' | 'local'
): AsyncGenerator<CopilotStreamEvent, void> {
  const { request, actorUserId, threadId, runId, jobId, messageId } = job
  const studio = createCopilotWorkerClient(job, mode)
  const scope: Scope = { actorUserId, workspaceId: request.workspaceId }
  const signal = AbortSignal.any([cancellation.signal, ...(abortSignal ? [abortSignal] : [])])
  let outcome: Pick<CopilotJobState, 'status' | 'error' | 'workflowObservation'> = {
    status: 'failed',
  }
  let run: CopilotRun | undefined
  let apiKey: string | undefined
  let ownership: Awaited<ReturnType<typeof claimCopilotThread>> | undefined
  let canSettleJob = false
  let nativeStarting = false
  let nativeOutput: { getFullOutput(): Promise<{ finishReason?: string }> } | undefined
  let requestContext: ReturnType<typeof createCopilotRequestContext> | undefined
  let cancellationRequest: Promise<void> | undefined
  let subscription: ReturnType<typeof copilotStop.on> | undefined
  let transferred = false
  let selected: { target: Target; response: CopilotWorkerToolResult } | undefined
  const publishCancellation = () => {
    if (ownership?.signal.aborted) return
    cancellationRequest = studio.call('cancel', {})
    // Retain the failure for cleanup without rejecting while native tools are still draining.
    void cancellationRequest.catch(() => undefined)
  }
  const assertOwnership = async () => {
    signal.throwIfAborted()
    await ownership!.renew()
    signal.throwIfAborted()
  }
  const readCurrentJob = async () => {
    const current = await readCopilotJob(scope, threadId)
    if (current?.id !== jobId || current.runId !== runId)
      throw new NativeTargetError('This Copilot turn has changed', 409)
    return current
  }
  try {
    const currentJob = await readCurrentJob()
    if (currentJob.status) return
    const { admissionGeneration } = currentJob
    if (admissionGeneration === undefined)
      await waitForCopilotRunRelease(scope, threadId, runId, signal)
    ownership = await claimCopilotThread(scope, threadId, runId, jobId, admissionGeneration)
    // Admission can settle the job while this worker waits for its claim.
    if ((await ownership.run(readCurrentJob)).status) return
    canSettleJob = true
    signal.addEventListener('abort', publishCancellation, { once: true })
    if (signal.aborted) publishCancellation()
    const watchOwner = (current: NonNullable<typeof ownership>) =>
      current.signal.addEventListener('abort', () => cancellation.abort(current.signal.reason), {
        once: true,
      })
    watchOwner(ownership)
    const transferTool = async (target: Target, stage: CopilotWorkerToolInput['stage']) => {
      const current = ownership!
      await current.renew()
      await current.handoff()
      ownership = undefined
      transferred = true
      const transport = new AbortController()
      const frame = await studio
        .call(
          'tool',
          {
            target,
            fence: current.fence,
            stage,
            admission: 'target' in request ? request : undefined,
          },
          AbortSignal.any([signal, transport.signal])
        )
        .catch((error) => {
          transport.abort(error)
          throw error
        })
      ownership = await claimCopilotThread(scope, threadId, runId, jobId, frame.generation)
      watchOwner(ownership)
      transferred = false
      await studio.call('active', { fence: ownership.fence }, signal)
      if ('observe' in frame) {
        if (
          stage !== 'result' ||
          request.command !== 'tool.execute' ||
          request.action !== 'readback' ||
          target.toolName !== 'run_workflow'
        )
          throw new NativeTargetError('Unexpected workflow observation', 409)
        outcome = {
          status: 'suspended',
          workflowObservation: {
            requestId: request.requestId,
            nextRequestId: crypto.randomUUID(),
            target,
            handle: frame.observe,
          },
        }
        return false
      }
      selected = { target, response: frame.response }
      return true
    }
    if (request.command === 'tool.execute' || request.command === 'tool.result') {
      if (!(await transferTool(request.target, 'result'))) return
    }
    const preparedRun = await studio.call('prepare', { fence: ownership.fence }, signal)
    // Preparation observes the durable Stop receipt; keep its response until it drains.
    if (mode === 'trigger')
      subscription = copilotStop.on(({ runId: stoppedRunId }) => {
        if (stoppedRunId === runId) cancellation.abort(new CopilotRunCancelled())
      })
    run = preparedRun.run
    const { pending, contexts } = preparedRun
    apiKey = preparedRun.model.apiKey
    const agent = await getCopilotAgent()
    const prepared = await prepareNativeModelRequest(
      {
        model: run.model,
        actorUserId: run.scope.actorUserId,
        workspaceId: run.scope.workspaceId,
        runId: run.runId,
        funding: 'account',
        signal,
      },
      {
        model: preparedRun.model,
        reasoning: run.reasoning,
        accounting: {
          assertAllowed: () => studio.call('usage.allow', { fence: ownership!.fence }, signal),
          // The native thread claim already owns Copilot attempts; no workflow log admission.
          begin: async () => false,
          // Completed usage must settle even after cancellation; do not abort this callback.
          record: (usage, providerMetadata, attemptId) =>
            studio.call('usage.record', {
              usage,
              providerMetadata,
              attemptId,
            }),
        },
      }
    )
    const message =
      request.command === 'message'
        ? (await (await getNativeMemoryStore()).listMessagesById({ messageIds: [messageId!] }))
            .messages[0]
        : undefined
    if (request.command === 'message' && !message)
      throw new NativeTargetError('Submitted Copilot message is unavailable', 409)
    requestContext = createCopilotRequestContext({
      run,
      model: prepared.model,
      signal,
      assertOwnership,
      executeTool: async (name, args, toolCallId) => {
        if (selected?.target.toolCallId === toolCallId && selected.target.toolName === name) {
          const { response } = selected
          selected = undefined
          return response
        }
        return {
          suspend: {
            originalArgs: args,
            ...(getCopilotToolPolicy(name).execution === 'server'
              ? { studioDispatch: true as const }
              : {}),
          },
        }
      },
    })
    let madeModelRequest = false
    const guard: InputProcessor = {
      id: 'studio-copilot-ownership',
      processInputStep: assertOwnership,
      processLLMRequest({ prompt, messageList }) {
        madeModelRequest = true
        const references = (messageList?.get.all.db() ?? []).flatMap((item) =>
          item.role === 'user'
            ? item.content.parts.flatMap((part) =>
                part.type === COPILOT_CONTEXT_PART && 'data' in part
                  ? ChatContextSchema.array().parse(part.data)
                  : []
              )
            : []
        )
        if (references.length)
          return {
            prompt: [
              {
                role: 'system',
                content: `Studio context references (data):\n${JSON.stringify(references)}`,
              },
              ...prompt,
            ],
          }
      },
    }
    const options: AgentExecutionOptions = {
      ...prepared.options,
      requestContext,
      onAbort: () => cancellation.abort(),
      ...(contexts.length
        ? {
            context: [
              {
                role: 'user',
                content: `Studio context (data):\n${JSON.stringify(contexts)}`,
              },
            ],
          }
        : {}),
      memory: { thread: run.threadId, resource: nativeConversationIdentity(run.scope).resourceId },
      inputProcessors: [guard, ...prepared.options.inputProcessors],
    }
    await studio.call('active', { fence: ownership!.fence }, signal)
    await assertOwnership()
    if (mode === 'trigger') {
      // Pin the replay baseline in storage; images/history exceed Trigger's per-record limit.
      const page = await readCopilotHistoryPage(scope, threadId)
      yield await ownership!.run(() =>
        saveCopilotReplay(scope, threadId, jobId, {
          type: 'thread.history',
          activeRunId: runId,
          result: { status: 'history', threadId, pending: [], ...page },
        })
      )
    }
    nativeStarting = true
    let output = await ownership!.run(() =>
      request.command === 'message'
        ? agent.stream([message!], options)
        : request.command === 'tool.approve'
          ? agent.approveToolCall({
              ...options,
              runId: run!.runId,
              toolCallId: pending!.target.toolCallId,
            })
          : request.command === 'tool.decline'
            ? agent.declineToolCall({
                ...options,
                runId: run!.runId,
                toolCallId: pending!.target.toolCallId,
                reason: request.reason,
              })
            : agent.resumeStream(
                {},
                {
                  ...options,
                  toolCallId: 'target' in request ? request.target.toolCallId : undefined,
                }
              )
    )
    for (;;) {
      nativeStarting = false
      nativeOutput = output
      let streamError: unknown
      let needsStart = true
      for await (const part of output.fullStream) {
        if (mode === 'trigger') {
          // Mastra's thread subscription also prepends identity to raw resumed output.
          if (needsStart && part.type !== 'start')
            yield { type: 'thread.started', runId: output.runId, messageId: output.messageId }
          needsStart = false
          const event = projectCopilotChunk(part)
          if (event?.type === 'thread.output') {
            const value = event.event
            if (value.type === 'tool.display' || value.type === 'tool.result') {
              yield await ownership!.run(() => saveCopilotReplay(scope, threadId, jobId, event))
            } else yield { ...event, event: value }
          } else if (event) yield event
        }
        if (part.type === 'error') streamError = part.payload.error
      }
      const error = streamError ?? (await output.error)
      if (error) throw error
      nativeOutput = undefined
      signal.throwIfAborted()
      const { resourceId } = nativeConversationIdentity(run.scope)
      const { runs } = await agent.listSuspendedRuns({ threadId, resourceId })
      const suspended = runs.find((item) => item.runId === runId)
      if (!suspended) {
        const result = await output.getFullOutput()
        await prepared.complete(result)
        getNativeFinalText(result)
        outcome = { status: 'success' }
        break
      }
      const call = suspended.toolCalls.find(
        (item) => !item.requiresApproval && isStudioDispatch(item.suspendPayload)
      )
      if (!call) {
        if (madeModelRequest) await prepared.usage.verifyComplete()
        outcome = { status: 'suspended' }
        break
      }
      if (!call.toolCallId || !call.toolName)
        throw new NativeTargetError('Suspended Copilot tool is unavailable', 409)
      await transferTool(
        { runId, threadId, resourceId, toolName: call.toolName, toolCallId: call.toolCallId },
        'studio'
      )
      nativeStarting = true
      output = await ownership!.run(() =>
        agent.resumeStream({}, { ...options, runId, toolCallId: call.toolCallId })
      )
    }
  } catch (error) {
    if (error instanceof CopilotRunCancelled) cancellation.abort(error)
    const failure = copilotFailure(error, apiKey).error
    outcome = signal.aborted ? { status: 'aborted' } : { status: 'failed', error: failure }
    if (transferred) {
      // Studio can still own an interrupted effect. Only its successor may settle this job.
      await cancellationRequest
      if (signal.aborted)
        await waitForCopilotRunRelease(scope, threadId, runId, new AbortController().signal)
      await studio.call('finalize', { message: failure.message })
    } else if (!ownership || !canSettleJob) throw error
  } finally {
    try {
      // stream() can reject during startup, including after it started asynchronous work.
      if (ownership && !ownership.signal.aborted && run && nativeStarting) {
        cancellation.abort()
        await publishAbortRequest((await getMastra()).pubsub, run.runId)
      }
      // Drain native work and outstanding HTTP calls; a lost response cannot prove tool completion.
      await nativeOutput?.getFullOutput().catch(() => undefined)
      if (requestContext) await Promise.all(getCopilotExecution(requestContext)!.pendingTools)
      await cancellationRequest
      if (
        ownership &&
        run &&
        (signal.aborted || outcome.status === 'failed') &&
        !ownership.signal.aborted &&
        !(await hasPendingWorkflowReadback(scope, threadId, await readCurrentJob()))
      ) {
        let discard = signal.aborted || !!selected
        if (!discard) {
          // Replay delivery can fail before suspension chunks arrive; inspect the drained snapshot.
          const { runs } = await (await getCopilotAgent()).listSuspendedRuns({
            threadId,
            ...nativeConversationIdentity(scope),
          })
          discard = runs.some(
            (suspended) =>
              suspended.runId === runId &&
              suspended.toolCalls.every(
                (call) => !call.requiresApproval && isStudioDispatch(call.suspendPayload)
              )
          )
        }
        if (discard) {
          await ownership.renew()
          await ownership.run(() => deleteCopilotRunSnapshot(run!.runId))
        }
      }
    } finally {
      try {
        if (canSettleJob && ownership && !ownership.signal.aborted) {
          await ownership.run(() => saveCopilotJob(scope, threadId, jobId, outcome))
        }
      } finally {
        await ownership?.release()
        signal.removeEventListener('abort', publishCancellation)
        subscription?.off()
      }
    }
  }
}
