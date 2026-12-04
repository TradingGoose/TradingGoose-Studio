import type { NextRequest } from 'next/server'
import { createLogger } from '@/lib/logs/console/logger'
import { McpClient } from '@/lib/mcp/client'
import { getParsedBody, withMcpAuth } from '@/lib/mcp/middleware'
import { McpServerConfigError, resolveMcpServerConfig } from '@/lib/mcp/service'
import { createMcpErrorResponse, createMcpSuccessResponse } from '@/lib/mcp/utils'
import { CreateMcpServerSchema } from '../schema'

const logger = createLogger('McpServerTestAPI')

export const dynamic = 'force-dynamic'

interface TestConnectionResult {
  success: boolean
  error?: string
  negotiatedVersion?: string
  toolCount?: number
  warnings?: string[]
}

export const POST = withMcpAuth('write')(
  async (request: NextRequest, { userId, workspaceId, requestId }) => {
    try {
      const parsed = CreateMcpServerSchema.safeParse(
        getParsedBody(request) || (await request.json())
      )
      if (!parsed.success) {
        return createMcpErrorResponse(parsed.error, 'Invalid request body', 400)
      }
      const body = parsed.data

      const testConfig = await resolveMcpServerConfig(
        {
          id: `test-${requestId}`,
          name: body.name,
          transport: body.transport,
          url: body.url,
          headers: body.headers,
          timeout: body.timeout || 10000,
          retries: 1,
          enabled: true,
        },
        userId,
        workspaceId
      )

      const result: TestConnectionResult = { success: false }
      let client: McpClient | null = null

      try {
        client = new McpClient(testConfig, {
          requireConsent: false,
          auditLevel: 'none',
          maxToolExecutionsPerHour: 0,
        })
        await client.connect()

        result.success = true
        result.negotiatedVersion = client.getNegotiatedVersion()

        try {
          const tools = await client.listTools()
          result.toolCount = tools.length
        } catch {
          result.warnings = ['Could not list tools from server']
        }

        const { preferred } = McpClient.getVersionInfo()
        if (result.negotiatedVersion !== preferred) {
          result.warnings ??= []
          result.warnings.push(
            `Server uses protocol version '${result.negotiatedVersion}' instead of preferred '${preferred}'`
          )
        }
      } catch (error) {
        result.success = false
        result.error = error instanceof Error ? error.message : 'Unknown connection error'
      } finally {
        try {
          await client?.disconnect()
        } catch (error) {
          logger.debug('Test client disconnect failed', error)
        }
      }

      return createMcpSuccessResponse(result, result.success ? 200 : 400)
    } catch (error) {
      if (error instanceof McpServerConfigError) {
        return createMcpErrorResponse(error, error.message, error.status)
      }
      logger.error(`[${requestId}] Error testing MCP server connection:`, error)
      return createMcpErrorResponse(error, 'Failed to test server connection', 500)
    }
  }
)
