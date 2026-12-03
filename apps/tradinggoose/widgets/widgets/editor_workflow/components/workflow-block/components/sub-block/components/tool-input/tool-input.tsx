import type React from 'react'
import { useEffect, useMemo, useState } from 'react'
import { isEqual } from 'lodash'
import { Server, WrenchIcon, XIcon } from 'lucide-react'
import { useLocale } from 'next-intl'
import { Toggle } from '@/components/ui/toggle'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { createCustomToolRuntimeId } from '@/lib/custom-tools/schema'
import { createLogger } from '@/lib/logs/console/logger'
import type { OAuthProvider } from '@/lib/oauth/oauth'
import { getIconTileStyle } from '@/lib/ui/icon-colors'
import { cn } from '@/lib/utils'
import {
  getProviderIdsForBlocks,
  isBlockAvailable,
  type ProviderAvailability,
} from '@/lib/workflows/block-availability'
import { evaluateSubBlockConditionValues } from '@/lib/workflows/sub-block-conditions'
import { useSubBlockValue } from '@/lib/yjs/use-workflow-doc'
import {
  readWorkflowSubBlockFieldValue,
  setWorkflowSubBlockValues,
} from '@/lib/yjs/workflow-session'
import { useWorkflowSession } from '@/lib/yjs/workflow-session-host'
import { getBlock, getBlocksByCategory } from '@/blocks'
import type { SubBlockConfig } from '@/blocks/types'
import { useCustomTools } from '@/hooks/queries/custom-tools'
import { useMcpTools } from '@/hooks/use-mcp-tools'
import {
  getLocalizedBlockName,
  getLocalizedToolParameterLabel,
  getLocalizedToolParametersConfig,
  getToolInputCopy,
  localizeWorkflowSubBlockConfig,
} from '@/i18n/block-editor'
import { useRouter } from '@/i18n/navigation'
import type { LocaleCode } from '@/i18n/utils'
import { formatTemplate } from '@/i18n/utils'
import { getToolParameterFieldPrefix } from '@/stores/workflows/utils'
import {
  getRenderableToolParameters,
  isPasswordParameter,
  type ToolParameterConfig,
} from '@/tools/params'
import { Dropdown } from '@/widgets/widgets/editor_workflow/components/workflow-block/components/sub-block/components'
import { ToolCredentialSelector } from '@/widgets/widgets/editor_workflow/components/workflow-block/components/sub-block/components/tool-input/components/tool-credential-selector'
import { ToolSubBlockRenderer } from '@/widgets/widgets/editor_workflow/components/workflow-block/components/sub-block/components/tool-input/components/tools/sub-block-renderer'
import { useWorkspaceId } from '@/widgets/widgets/editor_workflow/context/workflow-route-context'

const logger = createLogger('ToolInput')

interface ToolInputProps {
  blockId: string
  subBlockId: string
  isConnecting: boolean
  disabled?: boolean
}

interface ToolSelection {
  type: string
  title?: string
  toolId: string
  params: Record<string, any>
  isExpanded?: boolean
  schema?: any // For MCP tools
  operation?: string // For tools with multiple operations
  usageControl?: 'auto' | 'force' | 'none'
}

type StoredTool = ToolSelection & { instanceId: string }

function storedTools(value: unknown): StoredTool[] {
  return Array.isArray(value) && typeof value[0] === 'object' ? value : []
}

export function ToolInput({ blockId, subBlockId, isConnecting, disabled = false }: ToolInputProps) {
  const locale = useLocale() as LocaleCode
  const copy = getToolInputCopy(locale)
  const workspaceId = useWorkspaceId()
  const router = useRouter()
  const { transactWorkflow } = useWorkflowSession()
  const selectedTools = storedTools(useSubBlockValue(blockId, subBlockId))
  const [draggedId, setDraggedId] = useState<string | null>(null)
  const [dragOverId, setDragOverId] = useState<string | null>()
  const { data: customTools = [] } = useCustomTools(workspaceId)

  // MCP tools integration
  const { mcpTools } = useMcpTools(workspaceId)

  const allToolBlocks = useMemo(
    () => getBlocksByCategory('tools').filter((block) => block.type !== 'evaluator'),
    []
  )

  const [providerAvailability, setProviderAvailability] = useState<ProviderAvailability>({})

  useEffect(() => {
    let isMounted = true
    const providerIds = getProviderIdsForBlocks(allToolBlocks)
    if (providerIds.length === 0) return

    const loadAvailability = async () => {
      try {
        const query = `?providers=${encodeURIComponent(providerIds.join(','))}`
        const response = await fetch(`/api/auth/oauth/providers${query}`, {
          cache: 'no-store',
        })
        if (!response.ok || !isMounted) return
        const data = (await response.json()) as ProviderAvailability
        if (isMounted) setProviderAvailability(data)
      } catch {
        // Keep default availability on failure
      }
    }

    void loadAvailability()
    return () => {
      isMounted = false
    }
  }, [allToolBlocks])

  const toolBlocks = useMemo(
    () => allToolBlocks.filter((block) => isBlockAvailable(block, providerAvailability)),
    [allToolBlocks, providerAvailability]
  )

  const updateTools = (update: (tools: StoredTool[]) => StoredTool[]) =>
    transactWorkflow((doc) => {
      const current = storedTools(readWorkflowSubBlockFieldValue(doc, blockId, subBlockId))
      const next = update(current)
      if (next.length === current.length && next.every((tool, index) => tool === current[index]))
        return
      setWorkflowSubBlockValues(doc, [{ blockId, subBlockId, value: next }])
    })

  const updateTool = (instanceId: string, update: (tool: StoredTool) => StoredTool) =>
    updateTools((tools) =>
      tools.map((tool) => (tool.instanceId === instanceId ? update(tool) : tool))
    )

  const toolSelectorOptions = useMemo(() => {
    const baseOptions: Array<{
      label: string
      id: string
      icon?: React.ComponentType<{ className?: string }>
      group?: string
    }> = [
      {
        id: 'action:add-mcp',
        label: copy.createMcpServer,
        icon: Server,
        group: copy.actions,
      },
    ]

    const customToolOptions = customTools.map((tool) => ({
      id: `custom:${tool.id}`,
      label: tool.title,
      icon: WrenchIcon,
      group: copy.customTools,
    }))

    const mcpToolOptions = mcpTools.map((tool) => ({
      id: `mcp:${tool.id}`,
      label: `${tool.name} (${tool.serverName})`,
      icon: tool.icon,
      group: copy.mcpTools,
    }))

    const builtInOptions = toolBlocks.map((block) => ({
      id: `builtin:${block.type}`,
      label: getLocalizedBlockName(locale, block),
      icon: block.icon,
      group: copy.builtInTools,
    }))

    return [...baseOptions, ...customToolOptions, ...mcpToolOptions, ...builtInOptions]
  }, [copy, customTools, locale, mcpTools, toolBlocks])

  const hasMultipleOperations = (blockType: string) =>
    (getBlock(blockType)?.tools?.access.length ?? 0) > 1

  // Get operation options for a block
  const getOperationOptions = (blockType: string): { label: string; id: string }[] => {
    const block = getBlock(blockType)
    if (!block || !block.tools?.access) return []

    // Look for an operation dropdown in the block's subBlocks
    const operationSubBlock = block.subBlocks.find((sb) => sb.id === 'operation')
    if (
      operationSubBlock &&
      operationSubBlock.type === 'dropdown' &&
      Array.isArray(operationSubBlock.options)
    ) {
      return (localizeWorkflowSubBlockConfig(locale, operationSubBlock, blockType).options ??
        []) as { label: string; id: string }[]
    }

    // Use tool access ids when the block has no operation dropdown.
    return block.tools.access.map((toolId) => {
      try {
        const toolParams = getLocalizedToolParametersConfig(locale, toolId, block)
        return {
          id: toolId,
          label:
            getLocalizedToolParameterLabel(locale, toolId, toolParams?.toolConfig?.name) || toolId,
        }
      } catch (error) {
        console.error(`Error getting tool config for ${toolId}:`, error)
        return {
          id: toolId,
          label: toolId,
        }
      }
    })
  }

  // Get the correct tool ID based on operation
  const getToolIdForOperation = (blockType: string, operation?: string): string | undefined => {
    const block = getBlock(blockType)
    if (!block || !block.tools?.access) return undefined

    // If there's only one tool, return it
    if (block.tools.access.length === 1) {
      return block.tools.access[0]
    }

    // If there's an operation and a tool selection function, use it
    if (operation && block.tools?.config?.tool) {
      try {
        return block.tools.config.tool({ operation })
      } catch (error) {
        logger.error('Error selecting tool for operation:', error)
      }
    }

    // If there's an operation that matches a tool ID, use it
    if (operation && block.tools.access.includes(operation)) {
      return operation
    }

    // Default to first tool
    return block.tools.access[0]
  }

  const addToolToStore = (newTool: ToolSelection) => {
    updateTools((tools) => [
      ...tools.map((tool) => ({
        ...tool,
        isExpanded: false,
      })),
      { ...newTool, instanceId: crypto.randomUUID() },
    ])
  }

  const handleSelectTool = (toolBlock: (typeof toolBlocks)[0]) => {
    const hasOperations = hasMultipleOperations(toolBlock.type)
    const operationOptions = hasOperations ? getOperationOptions(toolBlock.type) : []
    const defaultOperation = operationOptions.length > 0 ? operationOptions[0].id : undefined

    const toolId = getToolIdForOperation(toolBlock.type, defaultOperation)
    if (!toolId) return

    if (!hasOperations && selectedTools.some((tool) => tool.toolId === toolId)) return

    const toolParams = getLocalizedToolParametersConfig(locale, toolId, toolBlock, {
      operation: defaultOperation,
    })
    if (!toolParams) return

    const initialParams: Record<string, any> = {}

    // Add default values from UI component configurations
    toolParams.userInputParameters.forEach((param) => {
      if (param.uiComponent?.value && !initialParams[param.id]) {
        const defaultValue =
          typeof param.uiComponent.value === 'function'
            ? param.uiComponent.value()
            : param.uiComponent.value
        initialParams[param.id] = defaultValue
      }
    })

    addToolToStore({
      type: toolBlock.type,
      title: getLocalizedBlockName(locale, toolBlock),
      toolId,
      params: initialParams,
      isExpanded: true,
      operation: defaultOperation,
      usageControl: 'auto',
    })
  }

  const handleToolSelection = (selectedId: string) => {
    if (disabled) return

    if (selectedId === 'action:add-mcp') {
      if (workspaceId) {
        router.push(`/workspace/${workspaceId}/dashboard`)
      }
      return
    }

    if (selectedId.startsWith('custom:')) {
      const customToolId = selectedId.replace('custom:', '')
      const customTool = customTools.find((tool) => tool.id === customToolId)
      if (customTool) {
        addToolToStore({
          type: 'custom-tool',
          toolId: createCustomToolRuntimeId(customTool.id),
          params: {},
          isExpanded: true,
          usageControl: 'auto',
        })
      }
      return
    }

    if (selectedId.startsWith('mcp:')) {
      const mcpToolId = selectedId.replace('mcp:', '')
      const mcpTool = mcpTools.find((tool) => tool.id === mcpToolId)
      if (mcpTool) {
        addToolToStore({
          type: 'mcp',
          title: mcpTool.name,
          toolId: mcpTool.id,
          params: {
            serverId: mcpTool.serverId,
            toolName: mcpTool.name,
          },
          isExpanded: true,
          usageControl: 'auto',
          schema: mcpTool.inputSchema,
        })
      }
      return
    }

    if (selectedId.startsWith('builtin:')) {
      const blockType = selectedId.replace('builtin:', '')
      const block = toolBlocks.find((b) => b.type === blockType)
      if (block) {
        handleSelectTool(block)
      }
    }
  }

  const handleRemoveTool = (instanceId: string) => {
    if (disabled) return
    updateTools((tools) => tools.filter((tool) => tool.instanceId !== instanceId))
  }

  const handleParamChange = (instanceId: string, paramId: string, paramValue: any) => {
    if (disabled) return

    updateTool(instanceId, (tool) => {
      if (isEqual(tool.params[paramId] ?? '', paramValue)) return tool

      const params = { ...tool.params, [paramId]: paramValue }
      const block = allToolBlocks.find((block) => block.type === tool.type)
      if (block) {
        const config = getLocalizedToolParametersConfig(locale, tool.toolId, block, {
          ...tool.params,
          operation: tool.operation,
        })
        const changed = new Set([paramId])
        for (const field of changed) {
          for (const { id, uiComponent } of config?.userInputParameters ?? []) {
            if (changed.has(id) || !uiComponent?.dependsOn?.includes(field)) continue
            params[id] = ''
            changed.add(id)
          }
        }
      }
      return { ...tool, params }
    })
  }

  const handleOperationChange = (instanceId: string, operation: string) => {
    if (disabled) return

    updateTool(instanceId, (tool) => {
      const newToolId = getToolIdForOperation(tool.type, operation)

      if (!newToolId) return tool

      // Get parameters for the new tool
      const toolBlock = allToolBlocks.find((block) => block.type === tool.type)
      const toolParams = getLocalizedToolParametersConfig(locale, newToolId, toolBlock, {
        ...tool.params,
        operation,
      })

      if (!toolParams) return tool

      const newParamIds = new Set(toolParams.userInputParameters.map((param) => param.id))
      const preservedParams = Object.fromEntries(
        Object.entries(tool.params).filter(([id]) => newParamIds.has(id))
      )
      return { ...tool, toolId: newToolId, operation, params: preservedParams }
    })
  }

  const handleUsageControlChange = (
    instanceId: string,
    usageControl: NonNullable<StoredTool['usageControl']>
  ) => {
    if (disabled) return

    updateTool(instanceId, (tool) => ({ ...tool, usageControl }))
  }

  const toggleToolExpansion = (instanceId: string) => {
    if (disabled) return
    updateTool(instanceId, (tool) => ({ ...tool, isExpanded: !tool.isExpanded }))
  }

  const handleDragStart = (e: React.DragEvent, instanceId: string) => {
    if (disabled) return
    setDraggedId(instanceId)
    e.dataTransfer.effectAllowed = 'move'
    e.dataTransfer.setData('text/html', '')
  }

  const handleDragOver = (e: React.DragEvent, targetId: string | null) => {
    if (disabled || draggedId === null) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    setDragOverId(targetId)
  }

  const handleDragEnd = () => {
    setDraggedId(null)
    setDragOverId(undefined)
  }

  const handleDrop = (e: React.DragEvent, targetId: string | null) => {
    if (disabled || draggedId === null || draggedId === targetId) return
    e.preventDefault()
    updateTools((tools) => {
      const source = tools.find((tool) => tool.instanceId === draggedId)
      if (!source) return tools
      const next = tools.filter((tool) => tool !== source)
      const target =
        targetId === null ? next.length : next.findIndex((tool) => tool.instanceId === targetId)
      if (target < 0) return tools
      next.splice(target, 0, source)
      return next
    })
    handleDragEnd()
  }

  // Tool parameters render through the same SubBlock path as first-class block fields.
  const renderParameterInput = (
    param: ToolParameterConfig,
    instanceId: string,
    currentToolParams: Record<string, any>,
    currentToolContext: Record<string, any>
  ) => {
    const uiComponent = param.uiComponent
    const subBlock = {
      ...uiComponent,
      id: `${getToolParameterFieldPrefix(subBlockId)}${instanceId}-${param.id}`,
      type: (uiComponent?.type || 'short-input') as SubBlockConfig['type'],
      title: uiComponent?.title ?? getLocalizedToolParameterLabel(locale, param.id),
      canonicalParamId: param.id,
      placeholder: uiComponent?.placeholder || param.description,
      required: param.required,
      password: uiComponent?.password || isPasswordParameter(param.id),
      acceptedTypes: Array.isArray(uiComponent?.acceptedTypes)
        ? uiComponent.acceptedTypes.join(',')
        : uiComponent?.acceptedTypes,
      value: uiComponent?.value as SubBlockConfig['value'],
      fetchOptions: uiComponent?.fetchOptions
        ? async (blockId, subBlockId, context) =>
            uiComponent.fetchOptions?.(blockId, subBlockId, {
              ...context,
              contextValues: currentToolContext,
            } as any) ?? []
        : undefined,
    } satisfies SubBlockConfig

    return (
      <ToolSubBlockRenderer
        blockId={blockId}
        instanceId={instanceId}
        subBlock={subBlock}
        toolParams={currentToolParams}
        contextValues={currentToolContext}
        onParamChange={handleParamChange}
        isConnecting={isConnecting}
        disabled={disabled}
      />
    )
  }

  const addToolPicker = (
    <Dropdown
      blockId={blockId}
      subBlockId={`${subBlockId}-tool-selector`}
      options={toolSelectorOptions}
      placeholder={copy.addTool}
      useStore={false}
      onChange={handleToolSelection}
      disabled={disabled}
      className='w-full'
      enableSearch
      searchPlaceholder={copy.searchTools}
    />
  )

  return (
    <div className='w-full'>
      {selectedTools.length === 0 ? (
        addToolPicker
      ) : (
        <div className='flex min-h-[2.5rem] w-full flex-wrap gap-2 rounded-md border border-input bg-transparent p-2 text-sm ring-offset-background'>
          {selectedTools.map((tool) => {
            const { instanceId } = tool
            const usageControl = tool.usageControl ?? 'auto'
            const usageHint = usageControl === 'none' ? 'deny' : usageControl
            // Handle custom tools and MCP tools differently
            const isCustomTool = tool.type === 'custom-tool'
            const isMcpTool = tool.type === 'mcp'
            const customTool = isCustomTool
              ? customTools.find((item) => createCustomToolRuntimeId(item.id) === tool.toolId)
              : undefined
            const toolBlock =
              !isCustomTool && !isMcpTool
                ? toolBlocks.find((block) => block.type === tool.type)
                : null

            // Get the current tool ID (may change based on operation)
            const currentToolId =
              !isCustomTool && !isMcpTool
                ? getToolIdForOperation(tool.type, tool.operation) || tool.toolId
                : tool.toolId
            const currentToolContext = { ...tool.params, operation: tool.operation }

            const toolParams =
              !isCustomTool && !isMcpTool
                ? getLocalizedToolParametersConfig(
                    locale,
                    currentToolId,
                    toolBlock ?? undefined,
                    currentToolContext
                  )
                : null

            const mcpTool = isMcpTool ? mcpTools.find((item) => item.id === tool.toolId) : null
            const schema = isMcpTool
              ? (tool.schema ?? mcpTool?.inputSchema)
              : customTool?.schema.function.parameters
            const displayParams: ToolParameterConfig[] = schema?.properties
              ? Object.entries(schema.properties).map(([id, param]: [string, any]) => ({
                  id,
                  type: param.type || 'string',
                  description: param.description,
                }))
              : (toolParams?.userInputParameters ?? [])

            const oauthConfig = toolParams?.toolConfig.oauth
            const ToolIcon = isCustomTool ? WrenchIcon : isMcpTool ? Server : toolBlock?.icon
            const iconStyle = isMcpTool
              ? (getIconTileStyle(mcpTool?.bgColor) ?? getIconTileStyle('#6366F1'))
              : getIconTileStyle(isCustomTool ? '#3B82F6' : toolBlock?.bgColor)
            const displayToolTitle = isCustomTool
              ? (customTool?.title ?? copy.customTools)
              : toolBlock
                ? getLocalizedBlockName(locale, toolBlock)
                : tool.title

            return (
              <div
                key={instanceId}
                className={cn(
                  'group relative flex flex-col transition-all duration-200 ease-in-out',
                  'w-full',
                  draggedId === instanceId ? 'scale-95 opacity-40' : '',
                  dragOverId === instanceId && draggedId !== instanceId && draggedId !== null
                    ? 'translate-y-1 transform'
                    : '',
                  selectedTools.length > 1 && !disabled ? 'cursor-grab active:cursor-grabbing' : ''
                )}
                draggable={!disabled}
                onDragStart={(e) => handleDragStart(e, instanceId)}
                onDragOver={(e) => handleDragOver(e, instanceId)}
                onDragEnd={handleDragEnd}
                onDrop={(e) => handleDrop(e, instanceId)}
              >
                <div
                  className={cn(
                    'flex flex-col overflow-visible rounded-md border bg-card',
                    dragOverId === instanceId && draggedId !== instanceId && draggedId !== null
                      ? 'border-t-2 border-t-muted-foreground/40'
                      : ''
                  )}
                >
                  <div
                    className={cn(
                      'flex items-center justify-between rounded-md bg-accent p-2',
                      'cursor-pointer'
                    )}
                    onClick={() => toggleToolExpansion(instanceId)}
                  >
                    <div className='flex min-w-0 flex-shrink-1 items-center gap-2 overflow-hidden'>
                      <div
                        className='relative flex h-5 w-5 flex-shrink-0 items-center justify-center overflow-hidden rounded-sm bg-background/60 text-foreground'
                        style={iconStyle}
                      >
                        {ToolIcon && (
                          <ToolIcon className='h-3 w-3' style={{ color: iconStyle?.color }} />
                        )}
                      </div>
                      <span className='truncate font-medium text-sm'>{displayToolTitle}</span>
                    </div>
                    <div className='ml-2 flex flex-shrink-0 items-center gap-1'>
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <Toggle
                              className='group flex h-6 items-center justify-center rounded-sm px-2 py-0 hover:bg-transparent focus-visible:ring-0 focus-visible:ring-offset-0 data-[pressed]:bg-transparent'
                              pressed={true}
                              onClick={(e: React.MouseEvent) => {
                                e.stopPropagation()
                                // Cycle through the states: auto -> force -> none -> auto
                                const nextState =
                                  usageControl === 'auto'
                                    ? 'force'
                                    : usageControl === 'force'
                                      ? 'none'
                                      : 'auto'
                                handleUsageControlChange(instanceId, nextState)
                              }}
                              aria-label={copy.toggleToolUsageControl}
                            >
                              <span className='font-medium text-muted-foreground text-xs'>
                                {copy.usageControl[usageControl]}
                              </span>
                            </Toggle>
                          }
                        />
                        <TooltipContent className='max-w-[280px] p-2' side='top'>
                          <p className='text-xs'>
                            <span className='font-medium'>{copy.usageControl[usageHint]}:</span>{' '}
                            {copy.usageControl[`${usageHint}Description`]}
                          </p>
                        </TooltipContent>
                      </Tooltip>
                      <button
                        onClick={(e) => {
                          e.stopPropagation()
                          handleRemoveTool(instanceId)
                        }}
                        className='text-muted-foreground hover:text-foreground'
                      >
                        <XIcon className='h-4 w-4' />
                      </button>
                    </div>
                  </div>

                  {tool.isExpanded && (
                    <div className='space-y-3 overflow-visible p-3'>
                      {/* Operation dropdown for tools with multiple operations */}
                      {(() => {
                        const hasOperations = hasMultipleOperations(tool.type)
                        const operationOptions = hasOperations ? getOperationOptions(tool.type) : []

                        return hasOperations && operationOptions.length > 0 ? (
                          <div className='relative min-w-0 space-y-1.5'>
                            <div className='font-medium text-muted-foreground text-xs'>
                              {copy.operation}
                            </div>
                            <div className='w-full min-w-0'>
                              <Dropdown
                                blockId={blockId}
                                subBlockId={`${subBlockId}-operation-${instanceId}`}
                                options={operationOptions}
                                placeholder={copy.selectOperation}
                                useStore={false}
                                valueOverride={tool.operation}
                                onChange={(value) => handleOperationChange(instanceId, value)}
                                disabled={disabled}
                              />
                            </div>
                          </div>
                        ) : null
                      })()}

                      {/* OAuth credential selector if required */}
                      {oauthConfig?.required && (
                        <div className='relative min-w-0 space-y-1.5'>
                          <div className='font-medium text-muted-foreground text-xs'>
                            {copy.account}
                          </div>
                          <div className='w-full min-w-0'>
                            <ToolCredentialSelector
                              value={tool.params.credential || ''}
                              onChange={(value) =>
                                handleParamChange(instanceId, 'credential', value)
                              }
                              provider={oauthConfig.provider as OAuthProvider}
                              requiredScopes={oauthConfig.additionalScopes || []}
                              label={formatTemplate(copy.selectProviderAccount, {
                                provider: oauthConfig.provider,
                              })}
                              serviceId={oauthConfig.provider}
                              disabled={disabled}
                            />
                          </div>
                        </div>
                      )}

                      {/* Tool parameters */}
                      {getRenderableToolParameters(displayParams)
                        .filter((param) =>
                          evaluateSubBlockConditionValues(
                            param.uiComponent?.condition,
                            currentToolContext
                          )
                        )
                        .map((param) => (
                          <div key={param.id} className='relative w-full min-w-0'>
                            {renderParameterInput(
                              param,
                              instanceId,
                              tool.params,
                              currentToolContext
                            )}
                          </div>
                        ))}
                    </div>
                  )}
                </div>
              </div>
            )
          })}

          {/* Drop zone for the end of the list */}
          {draggedId !== null && (
            <div
              className={cn(
                'h-2 w-full rounded transition-all duration-200 ease-in-out',
                dragOverId === null ? 'border-b-2 border-b-muted-foreground/40' : ''
              )}
              onDragOver={(e) => handleDragOver(e, null)}
              onDrop={(e) => handleDrop(e, null)}
            />
          )}

          {addToolPicker}
        </div>
      )}
    </div>
  )
}
