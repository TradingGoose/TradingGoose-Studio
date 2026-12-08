import type { ToolConfig } from '@/tools/types'

export interface SkillInput {
  skillId: string
  name?: string
  description?: string
}

export interface AgentInputs {
  model?: string
  responseFormat?: string | object
  tools?: ToolInput[]
  skills?: SkillInput[]
  systemPrompt?: string | object
  userPrompt?: string | object
  memories?: any
  reasoningEffort?: string | null
  apiKey?: string
}

export interface ToolInput {
  type?: string
  toolId?: string
  params?: Record<string, any> | null
  /** Captured at execution time before resolving saved references. */
  configuredParamIds?: string[]
  referenceParamIds?: string[]
  usageControl?: 'auto' | 'force' | 'none'
  operation?: string
}

export interface AgentToolConfig {
  id: string
  definition?: ToolConfig
  mcp?: { serverId: string; toolName: string }
  name?: string
  description: string
  params?: Record<string, any>
  configuredParamIds: string[]
  parameters: Record<string, any>
  usageControl?: 'auto' | 'force' | 'none'
}
