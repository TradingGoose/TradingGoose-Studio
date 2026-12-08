import { Agent, type AgentExecutionOptions } from '@mastra/core/agent'
import { toStandardSchema } from '@mastra/core/schema'
import { createTool } from '@mastra/core/tools'
import {
  buildCustomToolModelDescription,
  getCustomToolEntityIdFromRuntimeId,
} from '@/lib/custom-tools/schema'
import { createLogger } from '@/lib/logs/console/logger'
import { safeInferenceError } from '@/lib/mastra/errors'
import type { WorkflowMessage } from '@/lib/mastra/messages'
import { getReasoningOptions } from '@/lib/mastra/native-reasoning'
import { reasoningFromChoice } from '@/lib/mastra/reasoning'
import { assertListedModel } from '@/lib/mastra/registry'
import { prepareModelRequest } from '@/lib/mastra/request'
import { getInferenceFacts, getNativeFinalText, withInferenceFacts } from '@/lib/mastra/result'
import { getAgentMemory } from '@/lib/mastra/runtime'
import { mcpService } from '@/lib/mcp/service'
import { createMcpToolId } from '@/lib/mcp/utils'
import { getUserEntityPermissions } from '@/lib/permissions/utils'
import { parseResponseFormatSafely } from '@/lib/response-format'
import { extractExecutionFiles } from '@/lib/uploads/contexts/execution/execution-file-helpers'
import { stringifySubBlockValue } from '@/lib/workflows/subblock-values'
import { getBlock } from '@/blocks'
import { BlockType } from '@/executor/consts'
import type { AgentInputs, AgentToolConfig, ToolInput } from '@/executor/handlers/agent/types'
import {
  collectBlockData,
  getBlockToolExecutionId,
} from '@/executor/handlers/tool-execution-context'
import type {
  BlockHandler,
  ExecutionContext,
  NormalizedBlockOutput,
  StreamingExecution,
} from '@/executor/types'
import type { SerializedBlock } from '@/serializer/types'
import { executeTool, getToolAsync } from '@/tools'
import {
  createLLMToolSchema,
  createSchemaProperty,
  filterSchemaForLLM,
  getConfiguredToolParamIds,
} from '@/tools/params'
import { getTool } from '@/tools/utils'
import { watchExecutionCancellation } from './cancellation'
import {
  buildLoadSkillTool,
  buildSkillsSystemPromptSection,
  createSkillLoaderToolId,
} from './skill-loader'
import { resolveSkillMetadata } from './skills-resolver'

const logger = createLogger('AgentBlockHandler')
const MASTRA_DEFAULT_MAX_STEPS = 5

function formatReferenceParams(tool: ToolInput, inputSchema: Record<string, any>) {
  const params = { ...tool.params }
  // Mastra's JSON Schema adapter exposes its compiled root for subschema lookup.
  const schema = toStandardSchema(inputSchema) as ReturnType<typeof toStandardSchema> & {
    getAjv(): { getSchema(ref: string): ((value: unknown) => boolean) | undefined }
  }
  const schemaId = (inputSchema.$id ?? '').replace(/#$/, '')
  for (const id of tool.referenceParamIds ?? []) {
    const value = params[id]
    if (value == null || !Object.hasOwn(inputSchema.properties ?? {}, id)) continue
    const path = encodeURIComponent(id.replaceAll('~', '~0').replaceAll('/', '~1'))
    const validate = schema.getAjv().getSchema(`${schemaId}#/properties/${path}`)
    if (!validate || validate(value)) continue
    const text = stringifySubBlockValue(value)
    if (validate(text)) params[id] = text
  }
  return params
}

/**
 * Handler for Agent blocks that process LLM requests with optional tools.
 */
export class AgentBlockHandler implements BlockHandler {
  canHandle(block: SerializedBlock): boolean {
    return block.metadata?.id === BlockType.AGENT
  }

  /** Builds a native Agent request with resolved workflow inputs. */
  async execute(
    block: SerializedBlock,
    inputs: AgentInputs,
    context: ExecutionContext
  ): Promise<NormalizedBlockOutput | StreamingExecution> {
    logger.info(`Executing agent block: ${block.id}`)

    const { model, responseFormat } = inputs
    if (!model) throw new Error('Agent model is required')
    await assertListedModel(model, true)
    const reasoningOptions = getReasoningOptions(model)
    if (!reasoningOptions?.[0]?.values.length)
      throw new Error('Select an Agent model with active reasoning levels')
    const format = typeof responseFormat === 'string' ? responseFormat.trim() : responseFormat
    const schema = parseResponseFormatSafely(format, block.id)?.schema
    if (
      format != null &&
      format !== '' &&
      (!schema || typeof schema !== 'object' || Array.isArray(schema))
    )
      throw new Error('Invalid agent response format: expected a schema object')
    const formattedTools = await this.formatTools(inputs.tools || [], context)
    const skillInputs = Array.isArray(inputs.skills)
      ? inputs.skills.filter((skill) => skill?.skillId)
      : []
    const skillMetadata =
      skillInputs.length > 0 && context.workspaceId
        ? await resolveSkillMetadata(
            skillInputs,
            context.workspaceId,
            context.isDeployedContext !== false
          )
        : []
    const skillLoaderToolId = skillMetadata.length
      ? createSkillLoaderToolId(formattedTools.map((tool) => tool.id))
      : undefined
    if (skillLoaderToolId) formattedTools.push(buildLoadSkillTool(skillLoaderToolId, skillMetadata))

    const messages = this.buildMessages(inputs, skillMetadata, skillLoaderToolId)
    const selectedSystemMessages = messages.filter((message) => message.role === 'system')
    const modelMessages = messages.filter((message) => message.role !== 'system')
    const abortController = new AbortController()
    const { signal } = abortController
    const { tools, files } = createAgentToolSet(formattedTools, block, context, abortController)
    const policy = createForcedToolPolicy(formattedTools)
    const maxSteps = Math.max(MASTRA_DEFAULT_MAX_STEPS, policy.forcedCount + 1)
    const runId = crypto.randomUUID()
    if (
      !context.workspaceId ||
      !context.executionId ||
      !context.workflowId ||
      !context.workflowLogId
    )
      throw new Error('Workflow Agent history requires its execution scope')
    const history = {
      threadId: `workflow-agent:${runId}`,
      resourceId: `workflow-execution:${context.workspaceId}:${context.executionId}`,
      runId,
    }
    const work = await prepareModelRequest(
      {
        model,
        actorUserId: context.userId,
        workspaceId: context.workspaceId,
        workflowId: context.workflowId,
        runId,
        purpose: 'workflow-agent',
        funding: inputs.apiKey ? 'byok' : 'account',
        executionId: context.executionId,
        signal,
      },
      {
        apiKey: inputs.apiKey,
        reasoning: reasoningFromChoice(inputs.reasoningEffort, reasoningOptions),
      }
    )
    const agent = new Agent({
      id: block.id,
      name: block.metadata?.name || 'Workflow Agent',
      instructions: selectedSystemMessages,
      model: work.model,
      tools,
      memory: await getAgentMemory(),
      mastra: work.mastra,
    })
    const options = {
      ...work.options,
      maxSteps,
      memory: {
        resource: history.resourceId,
        thread: {
          id: history.threadId,
          metadata: {
            purpose: 'workflow-agent',
            logId: context.workflowLogId,
            systemMessages: selectedSystemMessages,
            workspaceId: context.workspaceId,
            executionId: context.executionId,
            workflowId: context.workflowId,
            blockId: context.currentVirtualBlockId ?? block.id,
            runId,
          },
        },
      },
      prepareStep: async (step) => {
        await cancellation.check()
        if (step.stepNumber === maxSteps - 1) return { tools: {}, toolChoice: 'none' }
        return policy.prepareStep(step)
      },
    } satisfies AgentExecutionOptions
    const cancellation = watchExecutionCancellation(context.shouldCancelExecution, abortController)
    const generate = async () => {
      try {
        const result = schema
          ? await agent.generate<NormalizedBlockOutput>(modelMessages, {
              ...options,
              structuredOutput: { schema },
            })
          : await agent.generate(modelMessages, options)
        const accounting = await work.complete(result)
        await cancellation.check()
        policy.assertComplete(result.steps)
        const answer = schema ? result.object : getNativeFinalText(result)
        const business = schema ? answer : { content: answer }
        if (!business || typeof business !== 'object' || Array.isArray(business))
          throw new Error('The model did not return a JSON object')
        const facts = { model, ...accounting }
        const output = withInferenceFacts(
          { ...facts, ...business },
          {
            ...facts,
            history,
            files: [...files.values()],
            generatedFields: Object.keys(facts).filter((key) => !Object.hasOwn(business, key)),
          }
        )
        return { output, answer }
      } catch (error) {
        const owned = { model, ...work.accounting() }
        const failure = Object.assign(new Error(safeInferenceError(error, inputs.apiKey)), owned)
        throw withInferenceFacts(failure, {
          ...owned,
          history,
          files: [...files.values()],
          generatedFields: Object.keys(owned),
        })
      } finally {
        cancellation.stop()
      }
    }
    const generation = generate()
    if (!this.shouldStream(block, context)) return (await generation).output

    // Workflow output is append-only. Publish the accepted answer once, after retries and tools.
    const execution: StreamingExecution['execution'] = { output: {} }
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          const { output, answer } = await generation
          Object.assign(execution.output, output)
          controller.enqueue(
            new TextEncoder().encode(typeof answer === 'string' ? answer : JSON.stringify(answer))
          )
          controller.close()
        } catch (error) {
          Object.assign(execution.output, error)
          controller.error(error)
        }
      },
      async cancel() {
        abortController.abort(new Error('Agent generation was cancelled'))
        await generation.catch(() => undefined)
      },
    })
    return { stream, execution }
  }

  private async formatTools(
    inputTools: ToolInput[],
    context: ExecutionContext
  ): Promise<AgentToolConfig[]> {
    return Promise.all(
      inputTools
        .filter((tool) => tool.usageControl !== 'none')
        .map((tool) => {
          if (tool.type === 'custom-tool') return this.createCustomTool(tool, context)
          if (tool.type === 'mcp') return this.createMcpTool(tool, context)
          return this.transformBlockTool(tool)
        })
    )
  }

  private async createCustomTool(
    tool: ToolInput,
    context: ExecutionContext
  ): Promise<AgentToolConfig> {
    const configuredParamIds = tool.configuredParamIds ?? getConfiguredToolParamIds(tool.params)
    const toolId = tool.toolId
    getCustomToolEntityIdFromRuntimeId(toolId)
    const definition = await getToolAsync(
      toolId!,
      context.workflowId,
      context.workspaceId,
      context.isDeployedContext !== false
    )
    if (!definition?.inputSchema) throw new Error(`Custom tool ${toolId} could not be resolved`)
    const userProvidedParams = formatReferenceParams(tool, definition.inputSchema)
    return {
      id: definition.id,
      definition,
      name: definition.name,
      description: buildCustomToolModelDescription({
        title: definition.name,
        description: definition.description,
      }),
      params: userProvidedParams,
      configuredParamIds,
      parameters: filterSchemaForLLM(
        definition.inputSchema,
        userProvidedParams,
        configuredParamIds
      ),
      usageControl: tool.usageControl || 'auto',
    }
  }

  private async createMcpTool(
    tool: ToolInput,
    context: ExecutionContext
  ): Promise<AgentToolConfig> {
    const { serverId, toolName, ...userProvidedParams } = tool.params || {}
    const configuredParamIds = (
      tool.configuredParamIds ?? getConfiguredToolParamIds(userProvidedParams)
    ).filter((key) => Object.hasOwn(userProvidedParams, key))
    if (!serverId || !toolName)
      throw new Error('MCP tool selection is missing serverId or toolName')
    if (!context.userId || !context.workspaceId)
      throw new Error('Authenticated workspace context is required for MCP tool discovery')
    const permission = await getUserEntityPermissions(
      context.userId,
      'workspace',
      context.workspaceId
    )
    if (!permission || !['read', 'write', 'admin'].includes(permission))
      throw new Error('Workspace access required for MCP operations')
    const discovered = await mcpService.discoverServerTools(
      context.userId,
      serverId,
      context.workspaceId,
      context.isDeployedContext !== false
    )
    const mcpTool = discovered.find((candidate) => candidate.name === toolName)
    if (!mcpTool) throw new Error(`MCP tool ${toolName} not found on server ${serverId}`)
    if (mcpTool.inputSchema.type !== 'object') throw new Error('MCP input schema must be an object')
    const params = formatReferenceParams(
      { ...tool, params: userProvidedParams },
      mcpTool.inputSchema
    )
    return {
      id: createMcpToolId(serverId, toolName),
      mcp: { serverId, toolName },
      name: toolName,
      description: mcpTool.description || `MCP tool ${toolName} from ${mcpTool.serverName}`,
      parameters: filterSchemaForLLM(
        { ...mcpTool.inputSchema, type: 'object' },
        params,
        configuredParamIds
      ),
      params,
      configuredParamIds,
      usageControl: tool.usageControl || 'auto',
    }
  }

  private transformBlockTool(tool: ToolInput) {
    const blockDef = tool.type && getBlock(tool.type)
    if (!blockDef) throw new Error(`Block definition not found for agent tool: ${tool.type}`)
    const toolId =
      (blockDef.tools?.access?.length || 0) > 1 && tool.operation && blockDef.tools?.config?.tool
        ? blockDef.tools.config.tool({ ...tool.params, operation: tool.operation })
        : blockDef.tools?.access?.[0]
    if (!toolId) throw new Error(`No tool configured for agent tool: ${tool.type}`)
    const toolConfig = getTool(toolId)
    if (!toolConfig) throw new Error(`Agent tool ${toolId} could not be resolved`)
    const configuredParamIds = tool.configuredParamIds ?? getConfiguredToolParamIds(tool.params)
    const params = formatReferenceParams(tool, {
      type: 'object',
      properties: Object.fromEntries(
        Object.entries(toolConfig.params).map(([id, param]) => [
          id,
          createSchemaProperty(param.type, param.description || ''),
        ])
      ),
    })
    return {
      id: toolConfig.id,
      name: toolConfig.name,
      description: toolConfig.description,
      params,
      configuredParamIds,
      parameters: createLLMToolSchema(toolConfig, params, configuredParamIds),
      usageControl: tool.usageControl || 'auto',
    }
  }

  private shouldStream(block: SerializedBlock, context: ExecutionContext): boolean {
    const selectedOutputs = context.selectedOutputs ?? []
    return (
      Boolean(context.stream) &&
      (selectedOutputs.length === 0 ||
        selectedOutputs.some((outputId) => {
          if (outputId === block.id) return true
          const firstUnderscoreIndex = outputId.indexOf('_')
          return (
            firstUnderscoreIndex !== -1 && outputId.substring(0, firstUnderscoreIndex) === block.id
          )
        }))
    )
  }

  private buildMessages(
    inputs: AgentInputs,
    skillMetadata: Array<{ id: string; name: string; description: string }> = [],
    skillLoaderToolId?: string | null
  ): WorkflowMessage[] {
    let messages = this.processMemories(inputs.memories)

    if (inputs.systemPrompt) {
      messages = messages.filter((message) => message.role !== 'system')
      messages.unshift({ role: 'system', content: stringifySubBlockValue(inputs.systemPrompt) })
    }

    if (inputs.userPrompt) {
      messages.push({ role: 'user', content: stringifySubBlockValue(inputs.userPrompt) })
    }

    if (skillMetadata.length > 0 && skillLoaderToolId) {
      const skillSection = buildSkillsSystemPromptSection(skillMetadata, skillLoaderToolId)
      const systemIndex = messages.findIndex((message) => message.role === 'system')

      if (systemIndex >= 0) {
        // This is newly composed application text, not unchanged original Memory bytes.
        messages[systemIndex] = {
          ...messages[systemIndex],
          content: `${messages[systemIndex].content}${skillSection}`,
        }
      } else {
        messages.unshift({ role: 'system', content: skillSection.trim() })
      }
    }

    return messages
  }

  private processMemories(memories: any): WorkflowMessage[] {
    const records: any[] = Array.isArray(memories?.memories)
      ? memories.memories
      : Array.isArray(memories)
        ? memories
        : []
    return records
      .flatMap((memory) => (Array.isArray(memory.data) ? memory.data : [memory]))
      .filter(
        (message) =>
          typeof message.content === 'string' &&
          ['system', 'user', 'assistant'].includes(message.role)
      )
      .map(({ role, content }) => ({ role, content }))
  }
}

/** Allocate unique names within Mastra's limits; callbacks keep the original application tool ID. */
function namedAgentTools(configured: AgentToolConfig[]) {
  const maxLength = 63
  const named = configured.map((tool) => {
    let baseName = tool.id.replace(/[^a-zA-Z0-9_-]/g, '_')
    if (!/^[a-zA-Z_]/.test(baseName)) baseName = `_${baseName}`
    return { tool, baseName: baseName.slice(0, maxLength) }
  })
  const reserved = new Set(named.map(({ baseName }) => baseName))
  const counts = new Map<string, number>()
  return named.map(({ tool, baseName }) => {
    const duplicate = named.filter((candidate) => candidate.baseName === baseName).length > 1
    if (!duplicate) return { tool, nativeName: baseName }
    let index = counts.get(baseName) ?? 0
    let nativeName: string
    do {
      const suffix = `__instance_${++index}`
      nativeName = `${baseName.slice(0, maxLength - suffix.length)}${suffix}`
    } while (reserved.has(nativeName))
    counts.set(baseName, index)
    reserved.add(nativeName)
    return { tool, nativeName }
  })
}

/** Native tools invoke the existing authorization and workflow execution path. */
export function createAgentToolSet(
  configured: AgentToolConfig[],
  block: SerializedBlock,
  context: ExecutionContext,
  controller: AbortController
) {
  const { blockData, blockNameMapping } = collectBlockData(context)
  const toolExecutionId = getBlockToolExecutionId(block, context)
  const files = new Map<string, ReturnType<typeof extractExecutionFiles>[number]>()
  const tools = Object.fromEntries(
    namedAgentTools(configured).map(({ tool, nativeName }) => [
      nativeName,
      createTool({
        id: nativeName,
        strict: false,
        title: tool.name,
        description: tool.description,
        inputSchema: toStandardSchema<Record<string, unknown>>(tool.parameters),
        toModelOutput: (output) => ({ type: 'json', value: output }),
        execute: async (inputData, nativeContext) => {
          const generated =
            tool.definition || tool.mcp
              ? inputData
              : Object.fromEntries(
                  Object.entries(inputData).filter(([key]) =>
                    Object.hasOwn(tool.parameters.properties ?? {}, key)
                  )
                )
          const configured = Object.fromEntries(
            tool.configuredParamIds.map((key) => [key, tool.params?.[key]])
          )
          const params = { ...generated, ...configured }
          const result = await executeTool(
            tool.mcp ? 'mcp' : (tool.definition ?? tool.id),
            {
              ...(tool.mcp ? { ...tool.mcp, arguments: params } : params),
              _context: {
                workflowId: context.workflowId,
                workspaceId: context.workspaceId,
                workflowLogId: context.workflowLogId,
                toolExecutionId,
                submissionSource: context.submissionSource,
                userId: context.userId,
                executionId: context.executionId,
                isDeployedContext: context.isDeployedContext !== false,
              },
              envVars: context.environmentVariables,
              workflowVariables: context.workflowVariables,
              blockData,
              blockNameMapping,
            },
            false,
            context,
            { signal: nativeContext?.abortSignal }
          )
          const output = result.output
          const inference = getInferenceFacts(output)
          for (const file of extractExecutionFiles(output, inference?.files))
            files.set(file.id, file)
          if (result?.success === false) throw new Error(result.error || `Tool ${tool.id} failed`)
          const functional = inference ? { ...output } : output
          if (inference) for (const field of inference.generatedFields) delete functional[field]
          try {
            controller.signal.throwIfAborted()
            nativeContext?.abortSignal?.throwIfAborted()
            return functional
          } catch (error) {
            // The effect is already complete; refuse unsafe model continuation.
            controller.abort(error)
            throw error
          }
        },
      }),
    ])
  )
  return { tools, files }
}

/** Force names are selected from observed successful calls in configured order. */
export function createForcedToolPolicy(tools: AgentToolConfig[]) {
  const forcedIds = namedAgentTools(tools)
    .filter(({ tool }) => tool.usageControl === 'force')
    .map(({ nativeName }) => nativeName)
  const completedCount = (steps: any[] = []) => {
    let count = 0
    const seenCalls = new Set<string>()
    for (const step of steps)
      for (const call of step.toolCalls || []) {
        // prepareStep exposes flat AI SDK results; FullOutput exposes Mastra payload chunks.
        const data = call.payload || call
        if (seenCalls.has(data.toolCallId)) continue
        seenCalls.add(data.toolCallId)
        if (count >= forcedIds.length) continue
        if (data.toolName !== forcedIds[count])
          throw new Error(
            `Native named tool selection was not honored: expected forced tool ${forcedIds[count]}, received ${data.toolName}. Select a compatible model/tool/schema/thinking configuration or change this tool to Auto.`
          )
        if (
          (step.toolResults || []).some((result: any) => {
            const output = result.payload || result
            return (
              output.toolCallId === data.toolCallId &&
              !output.isError &&
              output.output?.type !== 'error-text' &&
              output.output?.type !== 'error-json'
            )
          })
        )
          count += 1
      }
    return count
  }
  return {
    forcedCount: forcedIds.length,
    prepareStep({ steps, tools }: { steps: any[]; tools?: Record<string, unknown> }) {
      const names = Object.keys(tools ?? {})
      const pending = forcedIds[completedCount(steps)]
      if (pending && !names.includes(pending))
        throw new Error(`Required Agent tool is unavailable: ${pending}`)
      return {
        activeTools: pending ? [pending] : names,
        toolChoice: pending ? { type: 'tool' as const, toolName: pending } : ('auto' as const),
      }
    },
    assertComplete(steps: any[] = []) {
      const pending = forcedIds.slice(completedCount(steps))
      if (pending.length)
        throw new Error(
          `Agent did not complete forced tools: ${pending.join(', ')}. Select a model and tool/schema/thinking configuration that supports named tool calls, or change these tools to Auto.`
        )
    },
  }
}
