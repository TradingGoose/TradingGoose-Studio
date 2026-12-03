import { db } from '@tradinggoose/db'
import { mcpServers } from '@tradinggoose/db/schema'
import { normalizeEntityFields } from '@/lib/copilot/entity-documents'
import { getEffectiveDecryptedEnv } from '@/lib/environment/utils'
import { createLogger } from '@/lib/logs/console/logger'
import { McpClient } from '@/lib/mcp/client'
import type {
  McpServerConfig,
  McpTool,
  McpToolCall,
  McpToolResult,
  McpTransport,
} from '@/lib/mcp/types'
import { MCP_ENV_REFERENCE, validateMcpServerUrl } from '@/lib/mcp/url-validator'
import { savedEntityRowToContent } from '@/lib/yjs/entity-state'
import {
  readSavedEntityFieldsForExecution,
  readSavedEntityListFieldsForExecution,
} from '@/lib/yjs/server/bootstrap-review-target'
import {
  type EntityListBeforeInsert,
  lockSavedEntityList,
  readEntityListMembersFromDb,
} from '@/lib/yjs/server/entity-loaders'
import { refreshEntityListSession } from '@/lib/yjs/server/snapshot-bridge'

const logger = createLogger('McpService')

export class McpServerNotFoundError extends Error {
  readonly status = 404

  constructor(serverId: string) {
    super(`Server ${serverId} not found or not accessible`)
    this.name = 'McpServerNotFoundError'
  }
}

export class McpServerConfigError extends Error {
  readonly status = 400

  constructor(message: string) {
    super(message)
    this.name = 'McpServerConfigError'
  }
}

export async function resolveMcpServerConfig(
  config: McpServerConfig,
  userId: string,
  workspaceId: string
) {
  const url = config.url ?? ''
  const headers = Object.entries(config.headers ?? {})
  const needsEnv = url.includes('{{') || headers.some(([, value]) => value.includes('{{'))
  const envVars: Record<string, string> = needsEnv
    ? await getEffectiveDecryptedEnv(userId, workspaceId)
    : {}
  const resolve = (value: string) =>
    value.replace(MCP_ENV_REFERENCE, (_, key: string) => {
      const name = key.trim()
      if (!Object.hasOwn(envVars, name)) {
        throw new McpServerConfigError(`Missing required environment variable: ${name}`)
      }
      return envVars[name]
    })

  const validation = validateMcpServerUrl(resolve(url))
  if (!validation.normalizedUrl) {
    throw new McpServerConfigError(`Invalid MCP server URL: ${validation.error}`)
  }
  return {
    ...config,
    url: validation.normalizedUrl,
    headers: Object.fromEntries(headers.map(([name, value]) => [name, resolve(value)])),
  }
}

class McpService {
  private toServerConfig(
    serverId: string,
    name: string,
    fields: Record<string, unknown>
  ): McpServerConfig {
    return {
      id: serverId,
      name,
      description: String(fields.description ?? '') || undefined,
      transport: fields.transport as McpTransport,
      url: String(fields.url ?? '') || undefined,
      headers: fields.headers as Record<string, string>,
      timeout: Number(fields.timeout ?? 30000),
      retries: Number(fields.retries ?? 3),
      enabled: fields.enabled !== false,
    }
  }

  async createWorkspaceServer(input: {
    userId: string
    workspaceId: string
    name: string
    fields: Record<string, unknown>
    beforeInsert?: EntityListBeforeInsert
  }): Promise<{ entityId: string; entityName: string; fields: Record<string, unknown> }> {
    let normalized: Record<string, unknown>
    try {
      normalized = normalizeEntityFields('mcp_server', input.fields)
    } catch (error) {
      throw new McpServerConfigError(error instanceof Error ? error.message : 'Invalid MCP server')
    }

    const entityId = crypto.randomUUID()
    const row = await db.transaction(async (tx) => {
      await lockSavedEntityList(tx, 'mcp_server', input.workspaceId)
      await input.beforeInsert?.(tx)
      const [created] = await tx
        .insert(mcpServers)
        .values({
          id: entityId,
          workspaceId: input.workspaceId,
          createdBy: input.userId,
          name: input.name,
          description: String(normalized.description ?? '') || null,
          transport: normalized.transport as McpTransport,
          url: String(normalized.url ?? '') || null,
          headers: normalized.headers,
          command: String(normalized.command ?? '') || null,
          args: Array.isArray(normalized.args) ? normalized.args.map(String) : [],
          env: normalized.env,
          timeout: Number(normalized.timeout ?? 30000),
          retries: Number(normalized.retries ?? 3),
          enabled: normalized.enabled !== false,
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        .returning()
      return created
    })

    if (!row) {
      throw new Error('Created MCP server was not returned from canonical insert')
    }

    await refreshEntityListSession('mcp_server', input.workspaceId)

    return {
      entityId,
      entityName: row.name,
      fields: savedEntityRowToContent('mcp_server', row),
    }
  }

  private async getServerConfig(
    serverId: string,
    workspaceId: string,
    isDeployedContext: boolean
  ): Promise<McpServerConfig> {
    try {
      const [rawFields, members] = await Promise.all([
        readSavedEntityFieldsForExecution('mcp_server', serverId, workspaceId, isDeployedContext),
        readEntityListMembersFromDb('mcp_server', workspaceId),
      ])
      const fields = normalizeEntityFields('mcp_server', rawFields)
      const name = members.find((member) => member.id === serverId)?.name
      if (name !== undefined && fields.enabled !== false) {
        return this.toServerConfig(serverId, name, fields)
      }
    } catch (error) {
      if ((error as { status?: number } | null)?.status !== 404) throw error
    }
    throw new McpServerNotFoundError(serverId)
  }

  private async getWorkspaceServers(
    workspaceId: string,
    isDeployedContext = true
  ): Promise<McpServerConfig[]> {
    const servers = await readSavedEntityListFieldsForExecution(
      'mcp_server',
      workspaceId,
      isDeployedContext
    )

    return servers.flatMap(({ entityId, entityName, fields: rawFields }) => {
      const { enabled, url } = rawFields
      if (enabled === false || url == null || (typeof url === 'string' && !url.trim())) return []

      try {
        const fields = normalizeEntityFields('mcp_server', rawFields)
        return [this.toServerConfig(entityId, entityName, fields)]
      } catch (error) {
        logger.warn(`Skipping invalid MCP server ${entityId} during workspace discovery:`, error)
        return []
      }
    })
  }

  private async withClient<T>(
    config: McpServerConfig,
    userId: string,
    workspaceId: string,
    run: (client: McpClient) => Promise<T>
  ): Promise<T> {
    const resolved = await resolveMcpServerConfig(config, userId, workspaceId)
    const client = new McpClient(resolved, {
      requireConsent: true,
      auditLevel: 'basic',
      maxToolExecutionsPerHour: 1000,
      allowedOrigins: [new URL(resolved.url).origin],
    })
    try {
      await client.connect()
      return await run(client)
    } finally {
      await client.disconnect()
    }
  }

  async executeTool(
    userId: string,
    serverId: string,
    toolCall: McpToolCall,
    workspaceId: string,
    isDeployedContext = true
  ): Promise<McpToolResult> {
    const config = await this.getServerConfig(serverId, workspaceId, isDeployedContext)
    return this.withClient(config, userId, workspaceId, (client) => client.callTool(toolCall))
  }

  async discoverTools(
    userId: string,
    workspaceId: string,
    isDeployedContext = true
  ): Promise<McpTool[]> {
    const servers = await this.getWorkspaceServers(workspaceId, isDeployedContext)
    const results = await Promise.allSettled(
      servers.map((config) =>
        this.withClient(config, userId, workspaceId, (client) => client.listTools())
      )
    )
    return results.flatMap((result, index) => {
      if (result.status === 'fulfilled') return result.value
      logger.warn(`Failed to discover tools from server ${servers[index].name}:`, result.reason)
      return []
    })
  }

  async discoverServerTools(
    userId: string,
    serverId: string,
    workspaceId: string,
    isDeployedContext = true
  ): Promise<McpTool[]> {
    const config = await this.getServerConfig(serverId, workspaceId, isDeployedContext)
    return this.withClient(config, userId, workspaceId, (client) => client.listTools())
  }
}

export const mcpService = new McpService()
