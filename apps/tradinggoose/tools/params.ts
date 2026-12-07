import { LISTING_IDENTITY_JSON_SCHEMA, LISTING_IDENTITY_VALUE_TYPE } from '@/lib/listing/identity'
import { createLogger } from '@/lib/logs/console/logger'
import { evaluateSubBlockConditionValues } from '@/lib/workflows/sub-block-conditions'
import { getDropdownDefaultValue } from '@/lib/workflows/subblock-values'
import type {
  BlockConfig,
  SubBlockCondition as ComponentCondition,
  SubBlockConfig,
  SubBlockOption,
} from '@/blocks/types'
import type { ParameterVisibility, ToolConfig, ToolParameterType } from '@/tools/types'
import { getTool } from '@/tools/utils'

const logger = createLogger('ToolsParams')

export type UIComponentConfig = Omit<
  Partial<SubBlockConfig>,
  'acceptedTypes' | 'condition' | 'dependsOn' | 'id' | 'options' | 'type' | 'value'
> & {
  type: SubBlockConfig['type'] | string
  subBlockId?: string
  options?: SubBlockOption[]
  condition?: ComponentCondition
  value?: unknown
  acceptedTypes?: string | string[]
  dependsOn?: string[]
}

export interface SchemaProperty {
  type: string | string[]
  description: string
  properties?: Record<string, SchemaProperty>
  items?: SchemaProperty
  required?: string[]
  additionalProperties?: boolean
  enum?: readonly string[]
}

export interface ToolSchema {
  type: 'object'
  properties: Record<string, SchemaProperty>
  required: string[]
}

export interface ToolParameterConfig {
  id: string
  type: ToolParameterType
  required?: boolean // Required for tool execution
  visibility?: ParameterVisibility // Controls who can/must provide this parameter
  userProvided?: boolean // User filled this parameter
  description?: string
  default?: unknown
  // UI component information from block config
  uiComponent?: UIComponentConfig
}

export interface ToolWithParameters {
  toolConfig: ToolConfig
  allParameters: ToolParameterConfig[]
  userInputParameters: ToolParameterConfig[] // Parameters shown to user
  requiredParameters: ToolParameterConfig[] // Must be filled by user or LLM
  optionalParameters: ToolParameterConfig[] // Nice to have, shown to user
}

const createSchemaProperty = (
  type: ToolConfig['params'][string]['type'],
  description: string
): SchemaProperty => {
  if (Array.isArray(type)) return { type, description }

  switch (type) {
    case 'string':
    case 'number':
    case 'boolean':
    case 'array':
      return { type, description }
    case 'json':
    case 'any':
    case 'object':
      return { type: 'object', description }
    case 'file':
      return { type: 'object', description }
    case 'file[]':
      return { type: 'array', description, items: { type: 'object', description: 'File' } }
    case LISTING_IDENTITY_VALUE_TYPE:
      return {
        ...LISTING_IDENTITY_JSON_SCHEMA,
        description,
      }
  }

  const unsupportedType: never = type
  throw new Error(`Unsupported tool parameter type: ${String(unsupportedType)}`)
}

const getCanonicalSubBlockParamId = (subBlock: SubBlockConfig): string =>
  subBlock.canonicalParamId ?? subBlock.id

const resolveSubBlockCondition = (
  condition: SubBlockConfig['condition']
): ComponentCondition | undefined => (typeof condition === 'function' ? condition() : condition)

const resolveSubBlockOptions = (options: SubBlockConfig['options']) =>
  typeof options === 'function' ? options() : options

const resolveDependsOn = (dependsOn: SubBlockConfig['dependsOn']): string[] | undefined => {
  if (Array.isArray(dependsOn)) return dependsOn
  return dependsOn?.all ?? dependsOn?.any
}

export function getToolParameterParents(
  field: ToolParameterConfig | undefined,
  params: Record<string, unknown>
): [string, unknown][] {
  return field?.uiComponent?.dependsOn?.map((id) => [id, params[id] ?? null]) ?? []
}

export const TOOL_SELECTION_DEFAULTS = { isExpanded: true, usageControl: 'auto' } as const

const JSON_VALUE_TYPES = new Set(['checkbox-list', 'grouped-checkbox-list', 'file-upload', 'table'])

export const toToolParamValue = (type: string, value: unknown): any => {
  if (value === null || value === undefined) return ''
  if (typeof value === 'object' && !JSON_VALUE_TYPES.has(type)) return value
  return typeof value === 'string' ? value : JSON.stringify(value)
}

export function toToolInputValue(type: string, value: any): any {
  if (value === null || value === undefined || value === '') return ''
  if (type === 'switch') return value === true || value === 'true' || value === 'True'
  if (type === 'slider') {
    const numericValue = Number(value)
    return Number.isNaN(numericValue) ? '' : numericValue
  }
  if (JSON_VALUE_TYPES.has(type) && typeof value === 'string') {
    try {
      return JSON.parse(value)
    } catch {
      return value
    }
  }
  return value
}

export function getInitialToolParams(parameters: ToolParameterConfig[]): Record<string, any> {
  const initialParams: Record<string, any> = {}
  for (const { id, uiComponent } of parameters) {
    if (!uiComponent) continue
    const { type, value, options, autoSelectFirstOption, condition, dependsOn, fetchOptions } =
      uiComponent
    const configured = typeof value === 'function' ? value(initialParams) : value
    if (configured !== undefined) initialParams[id] = configured
    else if (type === 'dropdown' && !condition && !dependsOn?.length && !fetchOptions) {
      const option = getDropdownDefaultValue(options, autoSelectFirstOption)
      if (option !== undefined) initialParams[id] = toToolParamValue(type, option)
    }
  }
  return initialParams
}

const matchesConditionValue = (condition: ComponentCondition, value?: string): boolean => {
  if (!value) return false
  return evaluateSubBlockConditionValues(
    { ...condition, and: undefined },
    { [condition.field]: value }
  )
}

const getOperationIdsForTool = (blockConfig: BlockConfig, toolId: string): string[] => {
  const operationSubBlock = blockConfig.subBlocks.find((subBlock) => subBlock.id === 'operation')
  const operationOptions = resolveSubBlockOptions(operationSubBlock?.options)
  if (!Array.isArray(operationOptions)) return []

  return operationOptions
    .filter((option) => {
      const configuredToolId = blockConfig.tools.config?.tool({ operation: option.id })
      return configuredToolId === toolId || option.id === toolId
    })
    .map((option) => option.id)
}

/**
 * Gets all parameters for a tool, categorized by their usage
 * Also includes UI component information from block configurations
 */
export function getToolParametersConfig(
  toolId: string,
  blockConfig?: BlockConfig,
  contextValues?: Record<string, any>
): ToolWithParameters | null {
  try {
    const toolConfig = getTool(toolId)
    if (!toolConfig) {
      logger.warn(`Tool not found: ${toolId}`)
      return null
    }

    // Validate that toolConfig has required properties
    if (!toolConfig.params || typeof toolConfig.params !== 'object') {
      logger.warn(`Tool ${toolId} has invalid params configuration`)
      return null
    }

    const baseParamEntries = Object.entries(toolConfig.params)
    const operationIds = blockConfig ? getOperationIdsForTool(blockConfig, toolId) : []
    const preferredOperation = contextValues?.operation
    const operationId = operationIds.includes(preferredOperation)
      ? preferredOperation
      : operationIds[0]
    const conditionValues = { ...contextValues, operation: operationId ?? toolId }

    // Convert tool params to our standard format with UI component info
    const allParameters: ToolParameterConfig[] = baseParamEntries.map(([paramId, param]) => {
      const toolParam: ToolParameterConfig = {
        id: paramId,
        type: Array.isArray(param.type) ? param.type[0] : param.type,
        required: param.required ?? false,
        visibility: param.visibility ?? 'user-or-llm',
        description: param.description,
        default: param.default,
      }

      // Add UI component information from block config if available
      if (blockConfig) {
        const candidates = blockConfig.subBlocks.filter((sb) => {
          if (getCanonicalSubBlockParamId(sb) !== paramId) return false

          const condition = resolveSubBlockCondition(sb.condition)
          if (!condition || condition.field !== 'operation') return true

          return (
            matchesConditionValue(condition, toolId) ||
            operationIds.some((operation) => matchesConditionValue(condition, operation))
          )
        })
        // Retain inactive metadata so the renderer can still apply its visibility condition.
        let subBlock: SubBlockConfig | undefined =
          candidates.find((candidate) =>
            evaluateSubBlockConditionValues(candidate.condition, conditionValues)
          ) ?? candidates[0]

        // Special case: Check if this boolean parameter is part of a checkbox-list
        if (!subBlock && param.type === 'boolean') {
          // Look for a checkbox-list that includes this parameter as an option
          subBlock = blockConfig.subBlocks.find((sb) => {
            const options = resolveSubBlockOptions(sb.options)
            return (
              sb.type === 'checkbox-list' &&
              Array.isArray(options) &&
              options.some((opt: any) => opt.id === paramId)
            )
          })
        }

        if (subBlock) {
          const { id, ...uiComponent } = subBlock
          toolParam.uiComponent = {
            ...uiComponent,
            subBlockId: id,
            options: resolveSubBlockOptions(subBlock.options),
            condition: resolveSubBlockCondition(subBlock.condition),
            fetchOptionsCondition: resolveSubBlockCondition(subBlock.fetchOptionsCondition),
            dependsOn: resolveDependsOn(subBlock.dependsOn),
          }
        }
      }

      return toolParam
    })

    // Parameters that should be shown to the user for input
    const userInputParameters = allParameters.filter(
      (param) => param.visibility === 'user-or-llm' || param.visibility === 'user-only'
    )

    // Parameters that are required (must be filled by user or LLM)
    const requiredParameters = allParameters.filter((param) => param.required)

    // Parameters that are optional but can be provided by user
    const optionalParameters = allParameters.filter(
      (param) => param.visibility === 'user-only' && !param.required
    )

    return {
      toolConfig,
      allParameters,
      userInputParameters,
      requiredParameters,
      optionalParameters,
    }
  } catch (error) {
    logger.error('Error getting tool parameters config:', error)
    return null
  }
}

export function getRenderableToolParameters(
  parameters: ToolParameterConfig[]
): ToolParameterConfig[] {
  const renderedCheckboxLists = new Set<string>()

  return parameters.filter((param) => {
    const uiComponent = param.uiComponent
    if (uiComponent?.type !== 'checkbox-list' || !uiComponent.subBlockId) return true

    const condition = uiComponent.condition
    const conditionValue = Array.isArray(condition?.value)
      ? condition.value.join('|')
      : String(condition?.value ?? '')
    const renderKey = [
      uiComponent.subBlockId,
      condition?.field ?? '',
      conditionValue,
      condition?.not ? 'not' : '',
    ].join(':')

    if (renderedCheckboxLists.has(renderKey)) return false
    renderedCheckboxLists.add(renderKey)
    return true
  })
}

export const isConfiguredToolValue = (value: unknown): boolean =>
  value !== undefined && value !== null && value !== ''

export const getConfiguredToolParamIds = (params: Record<string, unknown> = {}): string[] =>
  Object.keys(params).filter((key) => isConfiguredToolValue(params[key]))

/**
 * Creates a tool schema for LLM with user-provided parameters excluded
 */
export function createLLMToolSchema(
  toolConfig: ToolConfig,
  userProvidedParams: Record<string, unknown>,
  configuredParamIds = getConfiguredToolParamIds(userProvidedParams)
): ToolSchema {
  const schema: ToolSchema = {
    type: 'object',
    properties: {},
    required: [],
  }

  // Only include parameters that the LLM should/can provide
  Object.entries(toolConfig.params).forEach(([paramId, param]) => {
    const isUserProvided = configuredParamIds.includes(paramId)

    // Skip parameters that user has already provided
    if (isUserProvided) {
      return
    }

    // Skip parameters that are user-only (never shown to LLM)
    if (param.visibility === 'user-only') {
      return
    }

    // Skip hidden parameters
    if (param.visibility === 'hidden') {
      return
    }

    schema.properties[paramId] = createSchemaProperty(param.type, param.description || '')

    // Add to required if LLM must provide it and it's originally required
    if (param.required) {
      schema.required.push(paramId)
    }
  })

  return schema
}

/**
 * Filters out user-provided parameters from tool schema for LLM
 */
export function filterSchemaForLLM<
  T extends { type: 'object'; properties?: ToolSchema['properties']; required?: string[] },
>(
  originalSchema: T,
  userProvidedParams: Record<string, unknown>,
  configuredParamIds = getConfiguredToolParamIds(userProvidedParams)
): T {
  if (!originalSchema || !originalSchema.properties) {
    return originalSchema
  }

  const filteredProperties = { ...originalSchema.properties }
  const filteredRequired = [...(originalSchema.required || [])]

  // Remove user-provided parameters from the schema
  configuredParamIds.forEach((paramKey) => {
    delete filteredProperties[paramKey]
    const reqIndex = filteredRequired.indexOf(paramKey)
    if (reqIndex > -1) {
      filteredRequired.splice(reqIndex, 1)
    }
  })

  return {
    ...originalSchema,
    properties: filteredProperties,
    required: filteredRequired,
  }
}

/**
 * Helper to check if a parameter should be treated as a password field
 */
export function isPasswordParameter(paramId: string): boolean {
  const passwordFields = [
    'password',
    'apiKey',
    'token',
    'secret',
    'key',
    'credential',
    'accessToken',
    'refreshToken',
    'botToken',
    'authToken',
  ]

  return passwordFields.some((field) => paramId.toLowerCase().includes(field.toLowerCase()))
}

/**
 * Formats parameter IDs into human-readable labels
 */
export function formatParameterLabel(paramId: string): string {
  // Special cases
  if (paramId === 'apiKey') return 'API Key'
  if (paramId === 'apiVersion') return 'API Version'
  if (paramId === 'accessToken') return 'Access Token'
  if (paramId === 'refreshToken') return 'Refresh Token'
  if (paramId === 'botToken') return 'Bot Token'

  // Handle underscore and hyphen separated words
  if (paramId.includes('_') || paramId.includes('-')) {
    return paramId
      .split(/[-_]/)
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(' ')
  }

  // Handle single character parameters
  if (paramId.length === 1) return paramId.toUpperCase()

  // Handle camelCase
  if (/[A-Z]/.test(paramId)) {
    const result = paramId.replace(/([A-Z])/g, ' $1')
    return (
      result.charAt(0).toUpperCase() +
      result
        .slice(1)
        .replace(/ Api/g, ' API')
        .replace(/ Id/g, ' ID')
        .replace(/ Url/g, ' URL')
        .replace(/ Uri/g, ' URI')
        .replace(/ Ui/g, ' UI')
    )
  }

  // Simple case - just capitalize first letter
  return paramId.charAt(0).toUpperCase() + paramId.slice(1)
}
