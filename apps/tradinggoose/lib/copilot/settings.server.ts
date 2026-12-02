import { resolveConfiguredModel } from '@/lib/mastra/connections'
import { getReasoningOptions } from '@/lib/mastra/native-reasoning'
import { getModelProviders } from '@/lib/mastra/providers'
import {
  type Reasoning,
  reasoningFromChoice,
  reasoningSelectionError,
} from '@/lib/mastra/reasoning'
import { isLanguageModel } from '@/lib/mastra/registry'
import { getCopilotSettings } from '@/lib/system-settings/service'
import { NativeTargetError } from './native/errors'
import { type CopilotSettings, getCopilotModelId } from './settings'

export function getAvailableCopilotModel(
  row: CopilotSettings['models'][number],
  providers: ReturnType<typeof getModelProviders>
) {
  if (
    !Object.hasOwn(providers, row.provider) ||
    !providers[row.provider].models.includes(row.model) ||
    !isLanguageModel(row.provider, row.model, true)
  )
    return
  const id = getCopilotModelId(row)
  const reasoningOptions = getReasoningOptions(id)
  if (reasoningOptions?.[0]?.values.length) return { id, label: id, reasoningOptions }
}

export async function validateCopilotModel(modelId?: string, reasoning?: Reasoning) {
  const settings = await getCopilotSettings()
  const first = settings.models[0]
  if (!first) {
    throw new NativeTargetError('Copilot models have not been configured by a system admin', 409)
  }
  const selected = modelId ?? getCopilotModelId(first)
  const row = settings.models.find((candidate) => getCopilotModelId(candidate) === selected)
  const options = row && getAvailableCopilotModel(row, getModelProviders())?.reasoningOptions
  if (!options) {
    throw new NativeTargetError('The selected Copilot model is no longer available', 422)
  }
  const error = reasoningSelectionError(selected, options, reasoning?.value)
  if (error) throw new NativeTargetError(error, 422)
  return { model: selected, reasoning: reasoning ?? reasoningFromChoice(undefined, options) }
}

export async function resolveCopilotModel(modelId?: string, reasoning?: Reasoning) {
  const { model } = await validateCopilotModel(modelId, reasoning)
  try {
    return await resolveConfiguredModel(model)
  } catch {
    throw new NativeTargetError(
      'The system connection for the selected Copilot model is not configured',
      409
    )
  }
}

export async function getPublicCopilotModels() {
  const settings = await getCopilotSettings()
  const available = getModelProviders()
  return {
    models: settings.models.flatMap((row) => getAvailableCopilotModel(row, available) ?? []),
  }
}
