import { isWorkflowParamType } from '@/lib/workflows/value-types'
import type { BlockOutput, OutputFieldDefinition, ParamConfig, ParamType } from '@/blocks/types'
import type { ToolConfig } from '@/tools/types'

export function resolveOutputType(
  outputs: Record<string, OutputFieldDefinition>
): Record<string, BlockOutput> {
  const resolvedOutputs: Record<string, BlockOutput> = {}

  for (const [key, outputType] of Object.entries(outputs)) {
    if (typeof outputType === 'object' && outputType !== null && 'type' in outputType) {
      resolvedOutputs[key] =
        outputType.type === 'object' && outputType.properties
          ? resolveOutputType(outputType.properties)
          : outputType.type
    } else {
      resolvedOutputs[key] = outputType as BlockOutput
    }
  }

  return resolvedOutputs
}

interface ToolInputOptions {
  includeHidden?: boolean
  include?: string[]
  exclude?: string[]
}

const toParamType = (type: string): ParamType => {
  if (isWorkflowParamType(type)) return type
  throw new Error(`Unsupported block input type: ${type}`)
}

export const requiredUserOnlyInput = (type: ParamType, description: string): ParamConfig => ({
  type,
  description,
  required: true,
  visibility: 'user-only',
})

export const buildInputsFromToolParams = (
  params: ToolConfig['params'],
  options: ToolInputOptions = {}
): Record<string, ParamConfig> => {
  const { includeHidden = false, include = [], exclude = [] } = options

  return Object.fromEntries(
    Object.entries(params)
      .filter(([key, config]) => {
        if (exclude.includes(key)) return false
        if (!includeHidden && config.visibility === 'hidden' && !include.includes(key)) {
          return false
        }
        return true
      })
      .map(([key, config]) => [
        key,
        {
          type: toParamType(Array.isArray(config.type) ? config.type[0] : config.type),
          description: config.description,
          required: config.required ?? false,
          visibility: config.visibility ?? 'user-or-llm',
        } satisfies ParamConfig,
      ])
  )
}
