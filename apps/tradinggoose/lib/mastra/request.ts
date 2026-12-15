import {
  assertModelUsageAllowed,
  beginWorkflowModelUsage,
  type ModelUsageScope,
  recordModelUsage,
} from '@/lib/billing/model-usage'
import { resolveConfiguredModel } from './connections'
import { prepareNativeModelRequest } from './native-request'
import { calculateNativeCost } from './pricing'
import { getMastra } from './runtime'
import { type NativeCost, type NativeUsage, sumNativeUsage } from './usage'
import type { NativeUsageAccounting } from './usage-processors'

/** All native inference uses the same Studio admission, pricing and usage ledger. */
export function createModelUsageAccounting(
  scope: ModelUsageScope,
  record: (
    scope: ModelUsageScope,
    usage: NativeUsage,
    cost: NativeCost,
    id: string
  ) => Promise<NativeCost> = recordModelUsage
): NativeUsageAccounting {
  return {
    assertAllowed: () => assertModelUsageAllowed(scope),
    begin: (attemptId) => beginWorkflowModelUsage(scope, attemptId),
    async record(usage, providerMetadata, attemptId) {
      const cost = await calculateNativeCost(scope.model, usage, providerMetadata)
      return record(scope, sumNativeUsage([{ usage }]), cost, attemptId)
    },
  }
}

/** Resolve current Studio credentials, then use the shared native request implementation. */
export async function prepareModelRequest(
  scope: Omit<ModelUsageScope, 'actorUserId'> & { actorUserId?: string },
  settings: {
    apiKey?: string
    modelSettings?: unknown
    reasoning?: import('./reasoning').Reasoning
  } = {}
) {
  if (!scope.actorUserId) throw new Error('An authenticated model actor is required')
  const apiKey = settings.apiKey?.trim() || undefined
  const actorScope: ModelUsageScope = {
    ...scope,
    actorUserId: scope.actorUserId,
    funding: apiKey ? scope.funding : 'account',
  }
  if (scope.executionId) {
    const lease = new AbortController()
    actorScope.requestLease = lease
    actorScope.signal = scope.signal ? AbortSignal.any([scope.signal, lease.signal]) : lease.signal
  }
  const mastra = await getMastra()
  const model = await resolveConfiguredModel(scope.model, apiKey)
  const prepared = await prepareNativeModelRequest(actorScope, {
    ...settings,
    model,
    accounting: createModelUsageAccounting(actorScope),
  })
  return {
    ...prepared,
    mastra,
    accounting() {
      actorScope.requestLease?.stop?.()
      return prepared.accounting()
    },
  }
}
