import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { discordGetServerTool, discordSendMessageTool } from '@/tools/discord'
import { gitlabGetProjectTool } from '@/tools/gitlab'
import { downloadExportFileTool } from '@/tools/google_vault'
import { jiraBulkRetrieveTool, jiraRetrieveTool, jiraUpdateTool, jiraWriteTool } from '@/tools/jira'
import { POST } from './route'

const proxyMocks = vi.hoisted(() => ({
  checkHybridAuth: vi.fn(),
  executeTool: vi.fn(),
  getTool: vi.fn(),
  validateRequiredParametersAfterMerge: vi.fn(),
}))

vi.mock('@/lib/auth/hybrid', () => ({ checkHybridAuth: proxyMocks.checkHybridAuth }))
vi.mock('@/lib/credentials/oauth-route', () => ({ resolveOAuthRouteCredential: vi.fn() }))
vi.mock('@/tools', () => ({ executeTool: proxyMocks.executeTool }))
vi.mock('@/tools/utils', () => ({
  getTool: proxyMocks.getTool,
  validateRequiredParametersAfterMerge: proxyMocks.validateRequiredParametersAfterMerge,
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
    proxyMocks.getTool.mockReturnValue({ id: 'watchlist_read_lists', outputs: {} })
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

  it.each([{}, { accessToken: null }, { accessToken: '' }])(
    'rejects missing GitLab credentials before proxy dispatch: %j',
    async (params) => {
      const { validateRequiredParametersAfterMerge } =
        await vi.importActual<typeof import('@/tools/utils')>('@/tools/utils')
      proxyMocks.validateRequiredParametersAfterMerge.mockImplementationOnce(
        validateRequiredParametersAfterMerge
      )
      proxyMocks.getTool.mockReturnValue(gitlabGetProjectTool)

      const response = await POST(request({ toolId: gitlabGetProjectTool.id, params }))

      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({
        success: false,
        error: '"Access Token" is required for GitLab Get Project',
      })
      expect(proxyMocks.executeTool).not.toHaveBeenCalled()
    }
  )

  describe('Vault export downloads', () => {
    beforeEach(async () => {
      const { validateRequiredParametersAfterMerge } =
        await vi.importActual<typeof import('@/tools/utils')>('@/tools/utils')
      proxyMocks.validateRequiredParametersAfterMerge.mockImplementation(
        validateRequiredParametersAfterMerge
      )
      proxyMocks.getTool.mockReturnValue(downloadExportFileTool)
    })

    afterEach(() => proxyMocks.validateRequiredParametersAfterMerge.mockReset())

    it('dispatches a Vault download with credentials, bucket and object but no matter', async () => {
      const params = {
        credential: 'vault-credential',
        bucketName: 'vault-bucket',
        objectName: 'exports/report.zip',
      }
      const response = await POST(request({ toolId: downloadExportFileTool.id, params }))

      expect(response.status).toBe(200)
      expect(proxyMocks.executeTool).toHaveBeenCalledExactlyOnceWith(
        downloadExportFileTool.id,
        expect.objectContaining(params),
        false,
        expect.objectContaining({ userId: 'user-1' })
      )
    })

    it.each([
      ['bucketName', 'Bucket Name'],
      ['objectName', 'Object Name'],
    ])('rejects missing Vault %s before dispatch', async (key, label) => {
      const configured = {
        credential: 'vault-credential',
        bucketName: 'vault-bucket',
        objectName: 'exports/report.zip',
      }
      const omitted = { ...configured }
      Reflect.deleteProperty(omitted, key)
      for (const params of [
        omitted,
        { ...configured, [key]: null },
        { ...configured, [key]: '' },
      ]) {
        const response = await POST(request({ toolId: downloadExportFileTool.id, params }))

        expect(response.status).toBe(400)
        expect(await response.json()).toMatchObject({
          success: false,
          error: `"${label}" is required for ${downloadExportFileTool.name}`,
        })
      }
      expect(proxyMocks.executeTool).not.toHaveBeenCalled()
    })
  })

  describe('Jira retrieval destinations', () => {
    beforeEach(async () => {
      const { validateRequiredParametersAfterMerge } =
        await vi.importActual<typeof import('@/tools/utils')>('@/tools/utils')
      proxyMocks.validateRequiredParametersAfterMerge.mockImplementation(
        validateRequiredParametersAfterMerge
      )
    })

    afterEach(() => proxyMocks.validateRequiredParametersAfterMerge.mockReset())

    it.each([
      { tool: jiraRetrieveTool, input: { issueKey: 'PROJ-1' } },
      { tool: jiraBulkRetrieveTool, input: { projectId: 'PROJ' } },
    ])('dispatches $tool.id with a cloud ID and no domain', async ({ tool, input }) => {
      const params = { ...input, cloudId: 'cloud-123', credential: 'jira-credential' }
      proxyMocks.getTool.mockReturnValue(tool)
      proxyMocks.executeTool.mockResolvedValue({ success: true, output: { summary: 'Issue' } })

      const response = await POST(request({ toolId: tool.id, params }))

      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ success: true, output: { summary: 'Issue' } })
      expect(proxyMocks.executeTool).toHaveBeenCalledOnce()
      expect(proxyMocks.executeTool).toHaveBeenCalledWith(
        tool.id,
        expect.objectContaining(params),
        true,
        expect.objectContaining({ userId: 'user-1' })
      )
    })

    it.each([
      { tool: jiraRetrieveTool, key: 'issueKey', label: 'Issue Key' },
      { tool: jiraBulkRetrieveTool, key: 'projectId', label: 'Project Id' },
      { tool: jiraUpdateTool, key: 'domain', label: 'Domain' },
      { tool: jiraWriteTool, key: 'domain', label: 'Domain' },
    ])('rejects missing $key before dispatching $tool.id', async ({ tool, key, label }) => {
      proxyMocks.getTool.mockReturnValue(tool)
      const configured = {
        credential: 'jira-credential',
        cloudId: 'cloud-123',
        domain: 'example.atlassian.net',
        issueKey: 'PROJ-1',
        projectId: 'PROJ',
        summary: 'Issue summary',
      }
      const omitted = { ...configured }
      Reflect.deleteProperty(omitted, key)
      for (const params of [
        omitted,
        { ...configured, [key]: null },
        { ...configured, [key]: '' },
      ]) {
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

  describe('Discord input requirements', () => {
    beforeEach(async () => {
      const { validateRequiredParametersAfterMerge } =
        await vi.importActual<typeof import('@/tools/utils')>('@/tools/utils')
      proxyMocks.validateRequiredParametersAfterMerge.mockImplementation(
        validateRequiredParametersAfterMerge
      )
    })

    afterEach(() => proxyMocks.validateRequiredParametersAfterMerge.mockReset())

    it.each([{}, { serverId: '234567890123456789' }])(
      'dispatches channel messages with optional server configuration: %j',
      async (server) => {
        const params = {
          botToken: 'owned-bot-token',
          channelId: '123456789012345678',
          content: 'Configured message',
          ...server,
        }
        proxyMocks.getTool.mockReturnValue(discordSendMessageTool)
        proxyMocks.executeTool.mockResolvedValue({ success: true, output: { message: 'Sent' } })

        const response = await POST(request({ toolId: discordSendMessageTool.id, params }))

        expect(response.status).toBe(200)
        expect(await response.json()).toMatchObject({ success: true, output: { message: 'Sent' } })
        expect(proxyMocks.executeTool).toHaveBeenCalledOnce()
        expect(proxyMocks.executeTool).toHaveBeenCalledWith(
          discordSendMessageTool.id,
          expect.objectContaining(params),
          true,
          expect.objectContaining({ userId: 'user-1' })
        )
      }
    )

    it.each([
      { tool: discordSendMessageTool, key: 'botToken', label: 'Bot Token' },
      { tool: discordSendMessageTool, key: 'channelId', label: 'Channel Id' },
      { tool: discordGetServerTool, key: 'serverId', label: 'Server Id' },
    ])('rejects missing $key before dispatching $tool.id', async ({ tool, key, label }) => {
      proxyMocks.getTool.mockReturnValue(tool)
      const configured = {
        botToken: 'owned-bot-token',
        channelId: '123456789012345678',
        serverId: '234567890123456789',
      }
      const omitted = { ...configured }
      Reflect.deleteProperty(omitted, key)
      for (const params of [
        omitted,
        { ...configured, [key]: null },
        { ...configured, [key]: '' },
      ]) {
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
})
