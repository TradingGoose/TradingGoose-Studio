import { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { discordGetServerTool, discordSendMessageTool } from '@/tools/discord'
import { gitlabGetProjectTool } from '@/tools/gitlab'
import { downloadExportFileTool } from '@/tools/google_vault'
import { jiraBulkRetrieveTool, jiraRetrieveTool, jiraUpdateTool, jiraWriteTool } from '@/tools/jira'
import { POST } from './route'

const proxyMocks = vi.hoisted(() => ({
  checkHybridAuth: vi.fn(),
  executeTool: vi.fn(),
  getTool: vi.fn(),
}))

vi.mock('@/lib/auth/hybrid', () => ({ checkHybridAuth: proxyMocks.checkHybridAuth }))
vi.mock('@/lib/credentials/oauth-route', () => ({ resolveOAuthRouteCredential: vi.fn() }))
vi.mock('@/tools', () => ({ executeTool: proxyMocks.executeTool }))
vi.mock('@/tools/utils', async (original) => ({
  ...(await original<typeof import('@/tools/utils')>()),
  getTool: proxyMocks.getTool,
}))
vi.mock('@/lib/environment', () => ({ isDev: false }))
vi.mock('@/lib/utils', () => ({ generateRequestId: () => 'request-1' }))
vi.mock('@/lib/logs/console/logger', () => ({
  createLogger: () => ({ error: vi.fn(), info: vi.fn(), warn: vi.fn() }),
}))

const request = (body: unknown) =>
  new NextRequest('http://localhost/api/proxy', {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  })

describe('POST /api/proxy tool execution', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    proxyMocks.checkHybridAuth.mockResolvedValue({ success: true, userId: 'user-1' })
    proxyMocks.getTool.mockReturnValue({ id: 'watchlist_read_lists', params: {}, outputs: {} })
    proxyMocks.executeTool.mockResolvedValue({ success: true, output: { watchlists: [] } })
  })

  it('rebuilds caller-controlled execution context from the authenticated principal', async () => {
    const response = await POST(
      request({
        toolId: 'watchlist_read_lists',
        params: {
          _context: {
            userId: 'attacker',
            workspaceId: 'workspace-2',
            toolExecutionId: 'attacker-execution',
          },
        },
        executionContext: {
          userId: 'attacker',
          workspaceId: 'workspace-2',
          toolExecutionId: 'attacker-execution',
        },
      })
    )

    expect(response.status).toBe(200)
    expect(proxyMocks.executeTool).toHaveBeenCalledWith(
      'watchlist_read_lists',
      {
        _context: {
          userId: 'user-1',
          workspaceId: 'workspace-2',
          toolExecutionId: 'request-1',
          submissionSource: 'manual',
          isDeployedContext: true,
        },
      },
      true,
      expect.objectContaining({ userId: 'user-1', workspaceId: 'workspace-2' })
    )
  })

  it('cannot move a workspace API key into another workspace', async () => {
    proxyMocks.checkHybridAuth.mockResolvedValue({
      success: true,
      userId: 'user-1',
      workspaceId: 'workspace-1',
      apiKeyType: 'workspace',
    })

    const response = await POST(
      request({
        toolId: 'watchlist_read_lists',
        params: { _context: { workspaceId: 'workspace-2' } },
      })
    )

    expect(response.status).toBe(403)
    expect(proxyMocks.executeTool).not.toHaveBeenCalled()
  })

  it.each([
    { tool: jiraRetrieveTool, params: { cloudId: 'cloud-123', issueKey: 'PROJ-1' }, files: false },
    {
      tool: jiraBulkRetrieveTool,
      params: { cloudId: 'cloud-123', projectId: 'PROJ' },
      files: false,
    },
    ...[{}, { serverId: 'server' }].map((server) => ({
      tool: discordSendMessageTool,
      params: { botToken: 'owned', channelId: 'channel', content: 'Message', ...server },
      files: false,
    })),
    {
      tool: downloadExportFileTool,
      params: { bucketName: 'bucket', objectName: 'export.zip' },
      files: true,
    },
  ])('dispatches valid $tool.id without unused configuration', async ({ tool, params, files }) => {
    proxyMocks.getTool.mockReturnValue(tool)
    const supplied = { credential: 'owned-credential', ...params }
    const response = await POST(request({ toolId: tool.id, params: supplied }))
    expect(response.status).toBe(200)
    expect(proxyMocks.executeTool).toHaveBeenCalledExactlyOnceWith(
      tool.id,
      expect.objectContaining(supplied),
      !files,
      expect.objectContaining({ userId: 'user-1' })
    )
  })

  it.each([
    [gitlabGetProjectTool, 'accessToken', 'Access Token'],
    [jiraRetrieveTool, 'issueKey', 'Issue Key'],
    [jiraBulkRetrieveTool, 'projectId', 'Project Id'],
    [jiraUpdateTool, 'domain', 'Domain'],
    [jiraWriteTool, 'domain', 'Domain'],
    [discordSendMessageTool, 'botToken', 'Bot Token'],
    [discordSendMessageTool, 'channelId', 'Channel Id'],
    [discordGetServerTool, 'serverId', 'Server Id'],
    [downloadExportFileTool, 'bucketName', 'Bucket Name'],
    [downloadExportFileTool, 'objectName', 'Object Name'],
  ] as const)('rejects missing %s %s before dispatch', async (tool, key, label) => {
    proxyMocks.getTool.mockReturnValue(tool)
    const configured = Object.fromEntries(Object.keys(tool.params).map((id) => [id, 'configured']))
    const omitted = { ...configured }
    delete omitted[key]
    for (const params of [omitted, { ...configured, [key]: null }, { ...configured, [key]: '' }]) {
      const response = await POST(request({ toolId: tool.id, params }))
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({
        success: false,
        error: `"${label}" is required for ${tool.name}`,
      })
    }
    expect(proxyMocks.executeTool).not.toHaveBeenCalled()
  })
})
