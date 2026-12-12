import { TABLE_SKILL_BLOBS } from '@mastra/core/storage'
import type { Scope } from '@/lib/copilot/native/contract'
import { NativeTargetError } from '@/lib/copilot/native/errors'
import { nativeConversationIdentity } from '@/lib/copilot/native/identity'
import { deleteNativeThread, getCopilotAgent } from '@/lib/mastra/runtime'
import {
  activeCopilotRunId,
  claimCopilotThread,
  deleteCopilotRunSnapshot,
  hasPendingWorkflowReadback,
  isCopilotJobActive,
  readCopilotJob,
  readCopilotThreadOwnership,
} from './ownership'
import { cancelCopilotRun, readCopilotCancellation } from './receipts'

export async function readCopilotThreadRun(scope: Scope, threadId: string) {
  const owner = await readCopilotThreadOwnership(scope, threadId)
  const job = await readCopilotJob(scope, threadId)
  const activeRunId = await activeCopilotRunId(job, owner)
  if (activeRunId) return activeRunId
  const { runs } = await (await getCopilotAgent()).listSuspendedRuns({
    threadId,
    resourceId: nativeConversationIdentity(scope).resourceId,
  })
  for (const run of runs) {
    if ((await readCopilotCancellation(run.runId)) !== 'settled') return run.runId
  }
}

/** Check suspensions under thread ownership before a new turn or deletion. */
export async function assertCopilotThreadReady(scope: Scope, threadId: string) {
  const job = await readCopilotJob(scope, threadId)
  const owner = await readCopilotThreadOwnership(scope, threadId)
  if (
    job &&
    !job.status &&
    job.runId !== owner?.ownerId &&
    !(await isCopilotJobActive(job)) &&
    !(await hasPendingWorkflowReadback(scope, threadId, job))
  )
    await cancelCopilotRun({ runId: job.runId, threadId, scope })
  const { runs } = await (await getCopilotAgent()).listSuspendedRuns({
    threadId,
    resourceId: nativeConversationIdentity(scope).resourceId,
  })
  for (const run of runs) {
    if ((await readCopilotCancellation(run.runId)) !== 'settled')
      throw new NativeTargetError('Resolve the pending tool or stop this response first', 409)
    await deleteCopilotRunSnapshot(run.runId)
  }
}

/** Delete the native conversation and its receipts while holding thread ownership. */
export async function deleteCopilotThread(scope: Scope, threadId: string) {
  const claim = await claimCopilotThread(scope, threadId, crypto.randomUUID())
  try {
    await assertCopilotThreadReady(scope, threadId)
    const job = await readCopilotJob(scope, threadId)
    await deleteNativeThread(threadId, claim.fence, async (transaction) => {
      if (job?.replay?.length)
        await transaction.none(
          `DELETE FROM "mastra"."${TABLE_SKILL_BLOBS}" WHERE hash = ANY($1::text[])`,
          [job.replay]
        )
      await transaction.none('DELETE FROM "public"."verification" WHERE identifier = $1', [
        claim.fence.runId,
      ])
    })
  } finally {
    await claim.release()
  }
}
