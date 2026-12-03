import { expect, it, vi } from 'vitest'
import { McpClient } from '@/lib/mcp/client'
import { readSavedEntityListFieldsForExecution } from '@/lib/yjs/server/bootstrap-review-target'
import { mcpService } from './service'

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }))
vi.mock('@/lib/logs/console/logger', () => ({
  createLogger: () => ({ warn, debug: vi.fn(), info: vi.fn(), error: vi.fn() }),
}))
vi.mock('@/lib/environment/utils', () => ({
  getEffectiveDecryptedEnv: async () => ({ MCP_HOST: 'example.com' }),
}))
vi.mock('@/lib/yjs/server/bootstrap-review-target', () => ({
  readSavedEntityListFieldsForExecution: vi.fn(),
}))
vi.mock('@/lib/mcp/client')

it('discovers configured servers while an enabled server is being edited', async () => {
  const server = (id: string, url: string | null, enabled = true) => ({
    entityId: id,
    entityName: id,
    fields: { transport: 'streamable-http', url, enabled },
  })
  vi.mocked(readSavedEntityListFieldsForExecution).mockResolvedValue([
    server('empty', ''),
    server('blank', '  '),
    server('missing', null),
    server('disabled', 'unfinished', false),
    server('malformed', 'not-a-url'),
    server('ready', 'https://{{MCP_HOST}}/mcp'),
  ])
  const tool = {
    name: 'lookup',
    serverId: 'ready',
    serverName: 'ready',
    inputSchema: { type: 'object' },
  }
  vi.mocked(McpClient.prototype.listTools).mockResolvedValue([tool])

  await expect(mcpService.discoverTools('user', 'workspace', false)).resolves.toEqual([tool])
  expect(McpClient).toHaveBeenCalledTimes(1)
  expect(McpClient).toHaveBeenCalledWith(
    expect.objectContaining({ id: 'ready', url: 'https://example.com/mcp' }),
    expect.objectContaining({ allowedOrigins: ['https://example.com'] })
  )
  expect(warn).toHaveBeenCalledTimes(1)
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('malformed'), expect.any(Error))
})
