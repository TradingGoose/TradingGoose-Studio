/**
 * @vitest-environment jsdom
 *
 * Tools Registry and Executor Unit Tests
 *
 * This file contains unit tests for the tools registry and executeTool function,
 * which are the central pieces of infrastructure for executing tools.
 */

import { Agent } from '@mastra/core/agent'
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { generateInternalToken } from '@/lib/auth/internal-token'
import { createMcpToolId } from '@/lib/mcp/utils'
import { getBlock } from '@/blocks'
import { AgentBlock } from '@/blocks/blocks/agent'
import { DiscordBlock } from '@/blocks/blocks/discord'
import { HistoricalDataBlock } from '@/blocks/blocks/historical_data'
import { MistralParseBlock } from '@/blocks/blocks/mistral_parse'
import { PostHogBlock } from '@/blocks/blocks/posthog'
import { createMinimalWorkflow } from '@/executor/__test-utils__/executor-mocks'
import { AgentBlockHandler, createAgentToolSet } from '@/executor/handlers/agent/agent-handler'
import { buildLoadSkillTool } from '@/executor/handlers/agent/skill-loader'
import { GenericBlockHandler } from '@/executor/handlers/generic/generic-handler'
import { InputResolver } from '@/executor/resolver/resolver'
import type { ExecutionContext } from '@/executor/types'
import { createMockFetch, mockEnvironmentVariables } from '@/tools/__test-utils__/test-tools'
import { discordGetServerTool, discordSendMessageTool } from '@/tools/discord'
import type { DiscordSendMessageParams } from '@/tools/discord/types'
import * as gitlabTools from '@/tools/gitlab'
import * as vaultTools from '@/tools/google_vault'
import { executeTool } from '@/tools/index'
import { jiraBulkRetrieveTool, jiraRetrieveTool, jiraUpdateTool, jiraWriteTool } from '@/tools/jira'
import type { JiraRetrieveBulkParams, JiraRetrieveParams } from '@/tools/jira/types'
import { historicalDataTool } from '@/tools/market_data/series'
import { mistralParserTool } from '@/tools/mistral'
import * as posthogTools from '@/tools/posthog'
import { tools } from '@/tools/registry'
import type { ToolConfig } from '@/tools/types'
import { getTool } from '@/tools/utils'

const dbMocks = vi.hoisted(() => {
  let rows: unknown[] = []
  const setRows = (nextRows: unknown[]) => {
    rows = nextRows
  }
  const limit = vi.fn(() => Promise.resolve(rows))
  const orderBy = vi.fn(() => Promise.resolve(rows))
  const whereResult = {
    limit,
    orderBy,
    then: (resolve: (value: unknown[]) => unknown, reject?: (reason: unknown) => unknown) =>
      Promise.resolve(rows).then(resolve, reject),
  }
  const where = vi.fn(() => whereResult)
  const from = vi.fn(() => ({ where }))
  const select = vi.fn(() => ({ from }))

  return { from, limit, orderBy, select, setRows, where }
})

vi.mock('@tradinggoose/db', () => ({
  db: {
    select: dbMocks.select,
  },
}))

vi.mock('@/lib/auth/internal-token', () => ({
  generateInternalToken: vi.fn().mockResolvedValue('mock-internal-token'),
}))

const yjsMocks = vi.hoisted(() => ({
  readSavedEntityFieldsForExecution: vi.fn(),
}))
const watchlistMocks = vi.hoisted(() => ({
  getWatchlist: vi.fn(),
  listWatchlists: vi.fn(),
}))

const permissionMocks = vi.hoisted(() => ({
  checkWorkspaceAccess: vi.fn(),
}))

vi.mock('@/lib/yjs/server/bootstrap-review-target', () => yjsMocks)
vi.mock('@/lib/watchlists/operations', () => watchlistMocks)
vi.mock(import('@/lib/permissions/utils'), async (importOriginal) => ({
  ...(await importOriginal()),
  checkWorkspaceAccess: permissionMocks.checkWorkspaceAccess,
}))

beforeEach(() => {
  permissionMocks.checkWorkspaceAccess.mockResolvedValue({ hasAccess: true, canWrite: true })
  watchlistMocks.getWatchlist.mockReset()
  watchlistMocks.listWatchlists.mockReset()
})

// Helper function to create mock ExecutionContext
const createMockExecutionContext = (overrides?: Partial<ExecutionContext>): ExecutionContext => ({
  workflowId: 'test-workflow',
  workspaceId: 'workspace-456',
  userId: 'user-123',
  blockStates: new Map(),
  blockLogs: [],
  metadata: { startTime: new Date().toISOString(), duration: 0 },
  environmentVariables: {},
  decisions: { router: new Map(), condition: new Map() },
  loopIterations: new Map(),
  loopItems: new Map(),
  completedLoops: new Set(),
  executedBlocks: new Set(),
  activeExecutionPath: new Set(),
  ...overrides,
})

describe('Tools Registry', () => {
  it('should include all expected built-in tools', () => {
    expect(Object.keys(tools).length).toBeGreaterThan(10)

    // Check for existence of some core tools
    expect(tools.http_request).toBeDefined()
    expect(tools.function_execute).toBeDefined()

    // Check for some integrations
    expect(tools.gmail_read).toBeDefined()
    expect(tools.gmail_send).toBeDefined()
    expect(tools.google_drive_list).toBeDefined()
    expect(tools.serper_search).toBeDefined()
  })

  it('getTool should return the correct tool by ID', () => {
    const httpTool = getTool('http_request')
    expect(httpTool).toBeDefined()
    expect(httpTool?.id).toBe('http_request')
    expect(httpTool?.name).toBe('HTTP Request')

    const gmailTool = getTool('gmail_read')
    expect(gmailTool).toBeDefined()
    expect(gmailTool?.id).toBe('gmail_read')
    expect(gmailTool?.name).toBe('Gmail Read')
  })

  it('getTool should return undefined for non-existent tool', () => {
    const nonExistentTool = getTool('non_existent_tool')
    expect(nonExistentTool).toBeUndefined()
  })

  it('does not expose removed watchlist mutation tools', async () => {
    for (const toolId of ['watchlist_add_listing', 'watchlist_remove_listing']) {
      expect((tools as Record<string, unknown>)[toolId]).toBeUndefined()
      expect(getTool(toolId)).toBeUndefined()

      await expect(executeTool(toolId, {})).resolves.toMatchObject({
        success: false,
        error: `Tool not found: ${toolId}`,
      })
    }
  })

  it('forwards live watchlist execution mode', async () => {
    const watchlist = {
      id: 'watchlist-b',
      workspaceId: 'workspace-456',
      name: 'Second',
      settings: { showLogo: true, showTicker: true, showDescription: true },
      items: [],
      createdAt: '',
      updatedAt: '',
    }
    watchlistMocks.getWatchlist.mockResolvedValueOnce(watchlist)
    watchlistMocks.listWatchlists.mockResolvedValueOnce([watchlist])
    const context = {
      userId: 'user-123',
      workspaceId: 'workspace-456',
      isDeployedContext: false,
    }

    await executeTool('watchlist_read_list_items', {
      watchlistId: 'watchlist-b',
      _context: context,
    })
    expect(watchlistMocks.getWatchlist).toHaveBeenCalledWith(
      { workspaceId: 'workspace-456' },
      'watchlist-b',
      false
    )

    await executeTool('watchlist_read_lists', { _context: context })
    expect(watchlistMocks.listWatchlists).toHaveBeenCalledWith(
      { workspaceId: 'workspace-456' },
      false
    )
  })

  it('rejects direct watchlist reads when the authenticated user lacks workspace access', async () => {
    permissionMocks.checkWorkspaceAccess.mockResolvedValueOnce({
      hasAccess: false,
      canWrite: false,
    })

    await expect(
      executeTool('watchlist_read_lists', {
        _context: { userId: 'user-123', workspaceId: 'workspace-other' },
      })
    ).resolves.toMatchObject({
      success: false,
      error: 'watchlist_read_lists requires read access to the workspace',
    })
    expect(watchlistMocks.listWatchlists).not.toHaveBeenCalled()
  })
})

describe('executeTool Function', () => {
  let cleanupEnvVars: () => void

  beforeEach(() => {
    vi.mocked(generateInternalToken).mockResolvedValue('mock-internal-token')
    dbMocks.setRows([])
    dbMocks.select.mockImplementation(() => ({ from: dbMocks.from }))
    dbMocks.from.mockImplementation(() => ({ where: dbMocks.where }))
    dbMocks.where.mockImplementation(() => ({
      limit: dbMocks.limit,
      orderBy: dbMocks.orderBy,
      then: (resolve: (value: unknown[]) => unknown, reject?: (reason: unknown) => unknown) =>
        Promise.resolve([]).then(resolve, reject),
    }))
    dbMocks.limit.mockImplementation(() => Promise.resolve([]))
    yjsMocks.readSavedEntityFieldsForExecution.mockRejectedValue(
      new Error('Saved entity was not found')
    )

    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({ success: true, output: { result: 'Direct request successful' } })
      )
    )

    // Set environment variables
    process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3000'
    cleanupEnvVars = mockEnvironmentVariables({
      NEXT_PUBLIC_APP_URL: 'http://localhost:3000',
    })
  })

  afterEach(() => {
    vi.resetAllMocks()
    cleanupEnvVars()
  })

  it('should execute a tool successfully', async () => {
    const result = await executeTool('http_request', {
      url: 'https://api.example.com/data',
      method: 'GET',
    })

    expect(result.success).toBe(true)
    expect(result.output).toBeDefined()
    expect(result.timing).toBeDefined()
    expect(result.timing?.startTime).toBeDefined()
    expect(result.timing?.endTime).toBeDefined()
    expect(result.timing?.duration).toBeGreaterThanOrEqual(0)
  })

  it.each(Object.values(gitlabTools))(
    'rejects missing user-owned credentials for $id before building or sending requests',
    async (tool) => {
      const headers = vi.spyOn(tool.request, 'headers')
      const originalWindow = global.window
      Object.defineProperty(global, 'window', { value: undefined, configurable: true })
      try {
        for (const params of [
          {},
          { accessToken: undefined },
          { accessToken: null },
          { accessToken: '' },
        ]) {
          expect(await executeTool(tool, params)).toMatchObject({
            success: false,
            error: `"Access Token" is required for ${tool.name}`,
          })
        }
        expect(headers).not.toHaveBeenCalled()
        expect(fetch).not.toHaveBeenCalled()
      } finally {
        headers.mockRestore()
        Object.defineProperty(global, 'window', { value: originalWindow, configurable: true })
      }
    }
  )

  it('sends a configured GitLab token unchanged', async () => {
    const originalWindow = global.window
    Object.defineProperty(global, 'window', { value: undefined, configurable: true })
    try {
      const result = await executeTool(gitlabTools.gitlabGetProjectTool, {
        projectId: 'group/project',
        accessToken: 'owned-token',
      })
      expect(result.success).toBe(true)
      expect(fetch).toHaveBeenCalledOnce()
      expect(fetch).toHaveBeenCalledWith(
        'https://gitlab.com/api/v4/projects/group%2Fproject',
        expect.objectContaining({ method: 'GET' })
      )
      const headers = new Headers(vi.mocked(fetch).mock.calls[0][1]?.headers)
      expect(headers.get('PRIVATE-TOKEN')).toBe('owned-token')
    } finally {
      Object.defineProperty(global, 'window', { value: originalWindow, configurable: true })
    }
  })

  it.each([
    {
      provider: 'yahoo-finance',
      credentials: {},
      auth: undefined,
      providerParams: undefined,
    },
    {
      provider: 'alpaca',
      credentials: { apiKey: 'owned-key', apiSecret: 'owned-secret', feed: 'iex' },
      auth: { apiKey: 'owned-key', apiSecret: 'owned-secret' },
      providerParams: { feed: 'iex' },
    },
    {
      provider: 'robinhood',
      credentials: { credentialId: 'owned-connection' },
      auth: undefined,
      providerParams: { credentialId: 'owned-connection' },
    },
  ])(
    'dispatches Historical Data for $provider without unrelated provider credentials',
    async ({ provider, credentials, auth, providerParams }) => {
      const listing = {
        listing_id: 'us-aapl',
        base_id: '',
        quote_id: '',
        listing_type: 'default',
      }
      const params = HistoricalDataBlock.tools.config!.params!({
        provider,
        listing,
        interval: '1h',
        rangeMode: 'latest',
        rangePresetId: '1d',
        ...credentials,
      })
      const bars = [{ timeStamp: '2026-12-01T12:00:00Z', close: 150 }]
      vi.mocked(fetch).mockResolvedValueOnce(Response.json({ listing, bars }))

      const result = await executeTool(historicalDataTool.id, params)

      expect(result).toMatchObject({ success: true, output: { listing, bars } })
      expect(fetch).toHaveBeenCalledOnce()
      expect(fetch).toHaveBeenCalledWith(
        'http://localhost:3000/api/providers',
        expect.objectContaining({ method: 'POST' })
      )
      const body = JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body))
      expect(body).toMatchObject({
        providerNamespace: 'market',
        provider,
        listing,
        windows: [params.window],
      })
      expect(body.auth).toEqual(auth)
      expect(body.providerParams).toEqual(providerParams)
    }
  )

  describe('Vault export downloads', () => {
    const tool = vaultTools.downloadExportFileTool
    const tokenUrl = 'http://localhost:3000/api/auth/oauth/token'
    const downloadUrl =
      'https://storage.googleapis.com/storage/v1/b/vault-bucket/o/exports%2Freport%20%231.zip?alt=media'
    const downloadParams = {
      accessToken: 'vault-token',
      bucketName: 'vault-bucket',
      objectName: 'exports/report #1.zip',
    } satisfies Parameters<typeof tool.request.headers>[0]

    it.each([{}, { matterId: 'matter-1' }])(
      'downloads a Vault export with optional matter configuration: %j',
      async (matter) => {
        vi.mocked(fetch).mockImplementation(async (url) =>
          String(url) === tokenUrl
            ? Response.json({ accessToken: downloadParams.accessToken })
            : new Response('export bytes', { headers: { 'Content-Type': 'application/zip' } })
        )

        const result = await executeTool(
          tool.id,
          { ...downloadParams, accessToken: undefined, credential: 'vault-credential', ...matter },
          false,
          createMockExecutionContext()
        )

        expect(result).toMatchObject({
          success: true,
          output: {
            file: {
              name: 'report #1.zip',
              mimeType: 'application/zip',
              data: Buffer.from('export bytes'),
              size: 12,
            },
          },
        })
        expect(tool.params.accessToken).toMatchObject({ required: true, visibility: 'hidden' })
        const calls = vi.mocked(fetch).mock.calls
        expect(calls.map(([url]) => url)).toEqual([tokenUrl, downloadUrl, downloadUrl])
        expect(JSON.parse(String(calls[0][1]?.body))).toEqual({
          credentialId: 'vault-credential',
          workflowId: 'test-workflow',
          workspaceId: 'workspace-456',
        })
        for (const [, request] of calls.slice(1)) {
          expect(request?.method).toBe('GET')
          expect(new Headers(request?.headers).get('Authorization')).toBe('Bearer vault-token')
        }
      }
    )

    it.each([
      ['bucketName', 'Bucket Name'],
      ['objectName', 'Object Name'],
    ])('rejects missing Vault %s before OAuth or requests', async (key, label) => {
      const configured = { ...downloadParams, credential: 'vault-credential' }
      const omitted = { ...configured }
      Reflect.deleteProperty(omitted, key)
      for (const params of [
        omitted,
        { ...configured, [key]: undefined },
        { ...configured, [key]: null },
        { ...configured, [key]: '' },
      ]) {
        expect(await executeTool(tool.id, params)).toMatchObject({
          success: false,
          error: `"${label}" is required for ${tool.name}`,
        })
      }
      expect(fetch).not.toHaveBeenCalled()
    })

    it('preserves required token checks in the Vault download transform', async () => {
      for (const accessToken of [undefined, null, '']) {
        await expect(
          tool.transformResponse!(Response.json({}), { ...downloadParams, accessToken } as never)
        ).rejects.toThrow('Missing required parameters for download')
      }
      expect(fetch).not.toHaveBeenCalled()
    })

    it.each([
      vaultTools.createMattersExportTool,
      vaultTools.listMattersExportTool,
      vaultTools.createMattersHoldsTool,
      vaultTools.listMattersHoldsTool,
    ])('still requires matterId for Vault $id', async (matterTool) => {
      for (const matter of [{}, { matterId: undefined }, { matterId: null }, { matterId: '' }]) {
        expect(
          await executeTool(`google_vault_${matterTool.id}`, {
            credential: 'vault-credential',
            exportName: 'Export',
            holdName: 'Hold',
            corpus: 'MAIL',
            ...matter,
          })
        ).toMatchObject({
          success: false,
          error: `"Matter Id" is required for ${matterTool.name}`,
        })
      }
      expect(fetch).not.toHaveBeenCalled()
    })
  })

  describe('Jira retrieval destinations', () => {
    const tokenUrl = 'http://localhost:3000/api/auth/oauth/token'
    const resourcesUrl = 'https://api.atlassian.com/oauth/token/accessible-resources'
    const resources = [
      { id: 'other-cloud', url: 'https://other.atlassian.net' },
      { id: 'cloud-123', url: 'https://example.atlassian.net' },
    ]
    const issue = { key: 'PROJ-1', fields: { summary: 'Issue summary' } }
    const readers = [
      {
        tool: jiraRetrieveTool,
        params: { issueKey: 'PROJ-1', cloudId: 'cloud-123' } satisfies Omit<
          JiraRetrieveParams,
          'accessToken'
        >,
        response: issue,
        output: { issueKey: 'PROJ-1', summary: 'Issue summary' },
        url: 'https://api.atlassian.com/ex/jira/cloud-123/rest/api/3/issue/PROJ-1?expand=renderedFields,names,schema,transitions,operations,editmeta,changelog',
        cloudRequests: 0,
        domainRequests: 2,
      },
      {
        tool: jiraBulkRetrieveTool,
        params: { projectId: 'PROJ', cloudId: 'cloud-123' } satisfies Omit<
          JiraRetrieveBulkParams,
          'accessToken'
        >,
        response: { issues: [issue], isLast: true },
        output: { issues: [{ summary: 'Issue summary', description: '' }] },
        url: `https://api.atlassian.com/ex/jira/cloud-123/rest/api/3/search/jql?${new URLSearchParams(
          {
            jql: 'project = "PROJ" ORDER BY updated DESC',
            fields: 'summary,description,created,updated',
            maxResults: '100',
          }
        )}`,
        cloudRequests: 1,
        domainRequests: 1,
      },
    ]

    it.each(
      readers.flatMap((reader) => ['cloudId', 'domain'].map((source) => ({ ...reader, source })))
    )('reads $tool.id using $source with an injected OAuth token', async (reader) => {
      vi.mocked(fetch).mockImplementation(async (input) =>
        Response.json(
          String(input) === tokenUrl
            ? { accessToken: 'jira-oauth-token' }
            : String(input) === resourcesUrl
              ? resources
              : reader.response
        )
      )
      const params = {
        ...reader.params,
        credential: 'jira-credential',
        ...(reader.source === 'domain'
          ? { cloudId: undefined, domain: 'EXAMPLE.atlassian.net' }
          : {}),
      }

      const result = await executeTool(reader.tool.id, params, false, createMockExecutionContext())

      expect(result).toMatchObject({ success: true, output: reader.output })
      expect(reader.tool.params.accessToken).toMatchObject({ required: true, visibility: 'hidden' })
      const calls = vi.mocked(fetch).mock.calls
      expect(calls.map(([url]) => url)).toEqual([
        tokenUrl,
        ...Array(reader.source === 'domain' ? reader.domainRequests : reader.cloudRequests).fill(
          resourcesUrl
        ),
        reader.url,
      ])
      expect(JSON.parse(String(calls[0][1]?.body))).toEqual({
        credentialId: 'jira-credential',
        workflowId: 'test-workflow',
        workspaceId: 'workspace-456',
      })
      for (const [, request] of calls.slice(1)) {
        expect(new Headers(request?.headers).get('Authorization')).toBe('Bearer jira-oauth-token')
      }
    })

    it.each([
      { tool: jiraRetrieveTool, key: 'issueKey', label: 'Issue Key' },
      { tool: jiraBulkRetrieveTool, key: 'projectId', label: 'Project Id' },
      { tool: jiraUpdateTool, key: 'domain', label: 'Domain' },
      { tool: jiraUpdateTool, key: 'issueKey', label: 'Issue Key' },
      { tool: jiraWriteTool, key: 'domain', label: 'Domain' },
      { tool: jiraWriteTool, key: 'projectId', label: 'Project Id' },
      { tool: jiraWriteTool, key: 'summary', label: 'Summary' },
    ])(
      'still requires $key for $tool.id before OAuth or requests',
      async ({ tool, key, label }) => {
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
        const headers = vi.spyOn(tool.request, 'headers')
        try {
          for (const params of [
            omitted,
            { ...configured, [key]: undefined },
            { ...configured, [key]: null },
            { ...configured, [key]: '' },
          ]) {
            expect(await executeTool(tool.id, params)).toMatchObject({
              success: false,
              error: `"${label}" is required for ${tool.name}`,
            })
          }
          expect(headers).not.toHaveBeenCalled()
          expect(fetch).not.toHaveBeenCalled()
        } finally {
          headers.mockRestore()
        }
      }
    )
  })

  describe('Discord input requirements', () => {
    const channelParams: DiscordSendMessageParams = {
      botToken: 'owned-bot-token',
      channelId: '123456789012345678',
    }

    it.each([{}, { serverId: '234567890123456789' }])(
      'sends channel messages with optional server configuration: %j',
      async (server) => {
        const result = await executeTool(discordSendMessageTool.id, {
          ...channelParams,
          ...server,
        })

        expect(result.success).toBe(true)
        expect(fetch).toHaveBeenCalledOnce()
        expect(fetch).toHaveBeenCalledWith(
          'http://localhost:3000/api/tools/discord/send-message',
          expect.objectContaining({ method: 'POST' })
        )
        expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body))).toEqual({
          ...channelParams,
          content: 'Message sent from TradingGoose',
          files: null,
        })
      }
    )

    it.each([
      ['botToken', 'Bot Token'],
      ['channelId', 'Channel Id'],
    ])('rejects missing Discord %s before building a request', async (key, label) => {
      const body = vi.spyOn(discordSendMessageTool.request, 'body')
      const omitted = { ...channelParams }
      Reflect.deleteProperty(omitted, key)
      try {
        for (const params of [
          omitted,
          { ...channelParams, [key]: undefined },
          { ...channelParams, [key]: null },
          { ...channelParams, [key]: '' },
        ]) {
          expect(await executeTool(discordSendMessageTool.id, params)).toMatchObject({
            success: false,
            error: `"${label}" is required for Discord Send Message`,
          })
        }
        expect(body).not.toHaveBeenCalled()
        expect(fetch).not.toHaveBeenCalled()
      } finally {
        body.mockRestore()
      }
    })

    it('still requires a server ID for Discord server lookups', async () => {
      for (const server of [{}, { serverId: undefined }, { serverId: null }, { serverId: '' }]) {
        expect(
          await executeTool(discordGetServerTool.id, {
            botToken: channelParams.botToken,
            ...server,
          })
        ).toMatchObject({
          success: false,
          error: '"Server Id" is required for Discord Get Server',
        })
      }
      expect(fetch).not.toHaveBeenCalled()

      expect(
        (
          await executeTool(discordGetServerTool.id, {
            botToken: channelParams.botToken,
            serverId: '234567890123456789',
          })
        ).success
      ).toBe(true)
      expect(fetch).toHaveBeenCalledOnce()
      expect(fetch).toHaveBeenCalledWith(
        'https://discord.com/api/v10/guilds/234567890123456789',
        expect.objectContaining({ method: 'GET' })
      )
      expect(new Headers(vi.mocked(fetch).mock.calls[0][1]?.headers).get('Authorization')).toBe(
        'Bot owned-bot-token'
      )
    })

    it('preserves Discord block setup requirements and configured message inputs', async () => {
      const prepare = DiscordBlock.tools.config!.params!
      expect(DiscordBlock.subBlocks.find(({ id }) => id === 'serverId')).toMatchObject({
        required: true,
      })
      for (const operation of [
        'discord_send_message',
        'discord_get_messages',
        'discord_get_server',
      ]) {
        expect(() => prepare({ ...channelParams, operation })).toThrow('Server ID is required.')
      }
      const files = [{ name: 'report.txt', path: '/uploads/report.txt' }]
      const params = prepare({
        ...channelParams,
        operation: 'discord_send_message',
        serverId: ' 234567890123456789 ',
        content: 'Configured message',
        attachmentFiles: files,
      })
      expect(params.serverId).toBe('234567890123456789')
      expect((await executeTool(discordSendMessageTool.id, params)).success).toBe(true)
      expect(fetch).toHaveBeenCalledOnce()
      expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body))).toEqual({
        ...channelParams,
        content: 'Configured message',
        files,
      })
    })
  })

  describe('PostHog region defaults', () => {
    const affectedTools: ToolConfig[] = [
      posthogTools.posthogCreateExperimentTool,
      posthogTools.posthogCreateFeatureFlagTool,
      posthogTools.posthogDeleteFeatureFlagTool,
      posthogTools.posthogEvaluateFlagsTool,
      posthogTools.posthogGetEventDefinitionTool,
      posthogTools.posthogGetExperimentTool,
      posthogTools.posthogGetFeatureFlagTool,
      posthogTools.posthogGetPropertyDefinitionTool,
      posthogTools.posthogListEventDefinitionsTool,
      posthogTools.posthogListExperimentsTool,
      posthogTools.posthogListFeatureFlagsTool,
      posthogTools.posthogListPropertyDefinitionsTool,
      posthogTools.posthogUpdateEventDefinitionTool,
      posthogTools.posthogUpdateFeatureFlagTool,
      posthogTools.posthogUpdatePropertyDefinitionTool,
    ]
    const configuredParams = (tool: ToolConfig) =>
      Object.fromEntries(
        Object.entries(tool.params)
          .filter(([id, param]) => id !== 'region' && param.required)
          .map(([id]) => [id, 'configured'])
      )

    it.each(affectedTools)(
      'preserves default US and configured region URLs for $id',
      async (tool) => {
        expect(tool.params.region).toMatchObject({
          required: false,
          visibility: 'user-only',
          default: 'us',
        })
        if (typeof tool.request.url !== 'function') throw new Error('Expected a URL builder')
        const params = configuredParams(tool)
        const usUrl = tool.request.url(params)
        expect(new URL(usUrl).hostname).toBe(
          tool.id === 'posthog_evaluate_flags' ? 'us.i.posthog.com' : 'us.posthog.com'
        )
        for (const region of [
          {},
          { region: undefined },
          { region: null },
          { region: '' },
          { region: 'us' },
          { region: 'eu' },
        ]) {
          vi.mocked(fetch).mockClear()
          vi.mocked(fetch).mockResolvedValueOnce(Response.json({ results: [] }))
          const result = await executeTool(tool.id, { ...params, ...region })
          expect(result.error).toBeUndefined()
          expect(fetch).toHaveBeenCalledOnce()
          expect(fetch).toHaveBeenCalledWith(
            region.region === 'eu' ? usUrl.replace('https://us.', 'https://eu.') : usUrl,
            expect.objectContaining({ method: tool.request.method })
          )
          expect(new Headers(vi.mocked(fetch).mock.calls[0][1]?.headers).get('Authorization')).toBe(
            'Bearer configured'
          )
        }
      }
    )

    it.each(affectedTools)(
      'still rejects missing credentials before requests for $id',
      async (tool) => {
        const credential = tool.params.projectApiKey ? 'projectApiKey' : 'apiKey'
        const label = credential === 'projectApiKey' ? 'Project Api Key' : 'Api Key'
        const headers = vi.spyOn(tool.request, 'headers')
        const params = configuredParams(tool)
        Reflect.deleteProperty(params, credential)
        try {
          for (const missing of [
            {},
            { [credential]: undefined },
            { [credential]: null },
            { [credential]: '' },
          ]) {
            expect(await executeTool(tool.id, { ...params, ...missing })).toMatchObject({
              success: false,
              error: `"${label}" is required for ${tool.name}`,
            })
          }
          expect(headers).not.toHaveBeenCalled()
          expect(fetch).not.toHaveBeenCalled()
        } finally {
          headers.mockRestore()
        }
      }
    )

    it.each([
      {
        tool: posthogTools.posthogUpdateEventDefinitionTool,
        patch: { description: '', tags: '', verified: false },
        expected: { description: '', verified: false },
      },
      {
        tool: posthogTools.posthogUpdatePropertyDefinitionTool,
        patch: { description: '', tags: '', verified: false, property_type: '' },
        expected: { description: '', verified: false, property_type: '' },
      },
      {
        tool: posthogTools.posthogUpdateFeatureFlagTool,
        patch: {
          name: '',
          key: '',
          active: false,
          ensureExperienceContinuity: false,
          rolloutPercentage: 0,
        },
        expected: {
          name: '',
          active: false,
          ensure_experience_continuity: false,
          rollout_percentage: 0,
        },
      },
      {
        tool: posthogTools.posthogUpdateSurveyTool,
        patch: {
          description: '',
          archived: false,
          startDate: null,
          endDate: null,
          linkedFlagId: null,
          responsesLimit: 0,
        },
        expected: {
          description: '',
          archived: false,
          start_date: null,
          end_date: null,
          linked_flag_id: null,
          responses_limit: 0,
        },
      },
    ])(
      'preserves exact PATCH values for $tool.id in either region',
      async ({ tool, patch, expected }) => {
        for (const region of [undefined, 'us', 'eu']) {
          vi.mocked(fetch).mockClear()
          expect(
            (await executeTool(tool.id, { ...configuredParams(tool), region, ...patch })).error
          ).toBeUndefined()
          expect(fetch).toHaveBeenCalledOnce()
          const [url, request] = vi.mocked(fetch).mock.calls[0]
          expect(new URL(String(url)).hostname).toBe(
            region === 'eu' ? 'eu.posthog.com' : 'us.posthog.com'
          )
          expect(request?.method).toBe('PATCH')
          expect(JSON.parse(String(request?.body))).toEqual(expected)
        }
      }
    )
  })

  describe('Mistral PDF inputs', () => {
    it.each([
      {
        label: 'document URL',
        input: { inputMethod: 'url', filePath: ' https://files.example/document.pdf ' },
        expected: 'https://files.example/document.pdf',
      },
      {
        label: 'uploaded URL',
        input: {
          inputMethod: 'upload',
          fileUpload: { url: 'https://files.example/document.pdf', path: '/uploads/ignored.pdf' },
        },
        expected: 'https://files.example/document.pdf',
      },
      {
        label: 'uploaded relative path',
        input: { inputMethod: 'upload', fileUpload: { path: '/uploads/document.pdf' } },
        expected: 'http://localhost:3000/uploads/document.pdf',
      },
      {
        label: 'workspace upload',
        input: {
          inputMethod: 'upload',
          fileUpload: {
            url: 'https://files.example/document.pdf',
            path: '/api/files/serve/workspace/document.pdf',
          },
        },
        expected: '/api/files/serve/workspace/document.pdf',
      },
    ])('dispatches $label through the existing builder', async ({ input, expected }) => {
      const params = MistralParseBlock.tools.config!.params!({ apiKey: 'owned', ...input })
      if (input.inputMethod === 'upload') expect(params).not.toHaveProperty('filePath')

      const result = await executeTool(mistralParserTool.id, params)

      expect(result.success).toBe(true)
      expect(fetch).toHaveBeenCalledOnce()
      expect(fetch).toHaveBeenCalledWith(
        'http://localhost:3000/api/tools/mistral/parse',
        expect.objectContaining({ method: 'POST' })
      )
      expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body))).toMatchObject({
        apiKey: 'owned',
        filePath: expected,
      })
    })

    it.each([
      { input: { inputMethod: 'url', filePath: ' ' }, error: 'PDF Document URL is required' },
      { input: { inputMethod: 'upload' }, error: 'Please upload a PDF document' },
    ])('retains block input validation: $error', ({ input, error }) => {
      expect(() => MistralParseBlock.tools.config!.params!({ apiKey: 'owned', ...input })).toThrow(
        error
      )
      expect(fetch).not.toHaveBeenCalled()
    })

    it.each([
      { input: {}, error: 'Missing or invalid file path' },
      { input: { fileUpload: {} }, error: 'Invalid file upload' },
      { input: { filePath: 'not a URL' }, error: 'Invalid URL format' },
      {
        input: { fileUpload: { url: 'ftp://files.example/document.pdf' } },
        error: 'Invalid protocol',
      },
      {
        input: { filePath: 'https://drive.google.com/document.pdf' },
        error: 'Google Drive links are not supported',
      },
    ])('rejects invalid document inputs before fetch: $error', async ({ input, error }) => {
      const result = await executeTool(mistralParserTool.id, { apiKey: 'owned', ...input })
      expect(result.success).toBe(false)
      expect(result.error).toContain(error)
      expect(fetch).not.toHaveBeenCalled()
    })

    it.each([{}, { apiKey: undefined }, { apiKey: null }, { apiKey: '' }])(
      'rejects missing credentials before building an upload request: %j',
      async (credentials) => {
        const body = vi.spyOn(mistralParserTool.request, 'body')
        try {
          expect(
            await executeTool(mistralParserTool.id, {
              fileUpload: { url: 'https://files.example/document.pdf' },
              ...credentials,
            })
          ).toMatchObject({ success: false, error: '"Api Key" is required for Mistral PDF Parser' })
          expect(body).not.toHaveBeenCalled()
          expect(fetch).not.toHaveBeenCalled()
        } finally {
          body.mockRestore()
        }
      }
    )
  })

  it.each(
    [null, ''].flatMap((value) => [
      { value, saved: null },
      { value, saved: '<variable.clear>' },
    ])
  )(
    'preserves required custom rejection for $value with saved $saved',
    async ({ value, saved }) => {
      const originalWindow = global.window
      const schema = {
        type: 'function',
        function: {
          description: 'Required nullable value',
          parameters: {
            type: 'object',
            properties: { value: { type: ['string', 'null'] } },
            required: ['value'],
          },
        },
      }
      yjsMocks.readSavedEntityFieldsForExecution.mockResolvedValue({
        codeText: 'return params.value',
        schemaText: JSON.stringify(schema),
      })
      dbMocks.orderBy.mockResolvedValue([{ id: 'required', name: 'Required value' }])
      try {
        Object.defineProperty(global, 'window', {
          value: undefined,
          writable: true,
          configurable: true,
        })
        const variables = { clear: { name: 'clear', type: 'plain', value } }
        const context = createMockExecutionContext({
          isDeployedContext: false,
          workflowVariables: variables,
        })
        const workflow = createMinimalWorkflow()
        const agentBlock = {
          ...workflow.blocks[1],
          metadata: { id: 'agent' },
          config: {
            tool: 'agent',
            params: {
              tools: [{ type: 'custom-tool', toolId: 'custom_required', params: { value: saved } }],
            },
          },
        }
        vi.mocked(getBlock).mockReturnValueOnce(AgentBlock)
        const inputs = new InputResolver(workflow, {}, variables, new Map()).resolveInputs(
          agentBlock,
          context
        )
        // biome-ignore lint/complexity/useLiteralKeys: Exercise the existing production factory.
        const configured = await new AgentBlockHandler()['formatTools'](inputs.tools, context)
        const definition = configured[0].definition!
        const builder = vi.spyOn(definition.request, 'body')
        const error = '"Value" is required for Required value'
        // The real dispatcher and late validator must still reject native-schema-valid clears.
        expect(await executeTool(definition, { value }, false, context)).toMatchObject({
          success: false,
          error,
        })
        const { tools } = createAgentToolSet(
          configured,
          createMinimalWorkflow().blocks[1],
          context,
          new AbortController()
        )
        let step = 0
        const model = new MastraLanguageModelV2Mock({
          doGenerate: async () => ({
            content:
              step++ === 0
                ? [
                    {
                      type: 'tool-call',
                      toolCallId: 'required-call',
                      toolName: 'custom_required',
                      input: JSON.stringify({ value: saved ? 'model replacement' : value }),
                    },
                  ]
                : [{ type: 'text', text: 'Tool rejected' }],
            finishReason: step === 1 ? 'tool-calls' : 'stop',
            usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
            warnings: [],
          }),
        })
        await new Agent({
          id: 'required',
          name: 'Required',
          instructions: '',
          model,
          tools,
        }).generate('Call', { maxSteps: 2 })
        expect(model.doGenerateCalls[0].tools?.[0]).toMatchObject({
          inputSchema: saved
            ? { properties: {}, required: [] }
            : { properties: { value: { type: ['string', 'null'] } }, required: ['value'] },
        })
        expect(model.doGenerateCalls[1].prompt).toContainEqual(
          expect.objectContaining({
            role: 'tool',
            content: expect.arrayContaining([
              expect.objectContaining({
                output: { type: 'error-text', value: error },
              }),
            ]),
          })
        )
        expect(builder).not.toHaveBeenCalled()
        expect(fetch).not.toHaveBeenCalled()
      } finally {
        Object.defineProperty(global, 'window', {
          value: originalWindow,
          writable: true,
          configurable: true,
        })
      }
    }
  )

  describe('PostHog saved references through the dispatcher', () => {
    it.each([
      {
        tool: posthogTools.posthogUpdateEventDefinitionTool,
        key: 'description',
        bodyKey: 'description',
        value: '',
        replacement: 'generated',
        generatedBody: 'generated',
      },
      {
        tool: posthogTools.posthogUpdatePropertyDefinitionTool,
        key: 'description',
        bodyKey: 'description',
        value: '',
        replacement: 'generated',
        generatedBody: 'generated',
      },
      {
        tool: posthogTools.posthogUpdateSurveyTool,
        key: 'description',
        bodyKey: 'description',
        value: '',
        replacement: 'generated',
        generatedBody: 'generated',
      },
      {
        tool: posthogTools.posthogUpdateSurveyTool,
        key: 'startDate',
        bodyKey: 'start_date',
        value: null,
        replacement: '2026-12-07',
        generatedBody: '2026-12-07',
      },
      {
        tool: posthogTools.posthogUpdateSurveyTool,
        key: 'endDate',
        bodyKey: 'end_date',
        value: null,
        replacement: '2026-12-08',
        generatedBody: '2026-12-08',
      },
      {
        tool: posthogTools.posthogUpdateSurveyTool,
        key: 'linkedFlagId',
        bodyKey: 'linked_flag_id',
        value: null,
        replacement: '123',
        generatedBody: '123',
      },
      {
        tool: posthogTools.posthogUpdateSurveyTool,
        key: 'responsesLimit',
        bodyKey: 'responses_limit',
        value: null,
        replacement: 0,
        generatedBody: 0,
      },
    ])(
      'preserves $tool.id $key ownership and exact PATCH values',
      async ({ tool, key, bodyKey, value, replacement, generatedBody }) => {
        for (const reference of [false, true]) {
          const variables = { clear: { name: 'clear', type: 'plain', value } }
          const context = createMockExecutionContext({ workflowVariables: variables })
          const workflow = createMinimalWorkflow()
          const agentBlock = {
            ...workflow.blocks[1],
            metadata: { id: 'agent' },
            config: {
              tool: 'agent',
              params: {
                tools: [
                  {
                    type: 'posthog',
                    operation: tool.id,
                    params: {
                      apiKey: 'owned',
                      projectId: '1',
                      surveyId: 'survey',
                      eventDefinitionId: 'event',
                      propertyDefinitionId: 'property',
                      [key]: reference ? '<variable.clear>' : value,
                    },
                  },
                ],
              },
            },
          }
          vi.mocked(getBlock).mockReturnValueOnce(AgentBlock)
          const inputs = new InputResolver(workflow, {}, variables, new Map()).resolveInputs(
            agentBlock,
            context
          )
          vi.mocked(getBlock).mockReturnValueOnce(PostHogBlock)
          // biome-ignore lint/complexity/useLiteralKeys: Use the production Agent factory after real resolution.
          const configured = await new AgentBlockHandler()['formatTools'](inputs.tools, context)
          expect(Object.hasOwn(configured[0].parameters.properties, key)).toBe(!reference)
          const { tools: native } = createAgentToolSet(
            configured,
            agentBlock,
            context,
            new AbortController()
          )

          for (const generated of [{}, { [key]: replacement }]) {
            vi.mocked(fetch).mockClear()
            await Object.values(native)[0].execute!(generated, {})
            expect(fetch).toHaveBeenCalledOnce()
            const request = vi.mocked(fetch).mock.calls[0][1]
            expect(request?.method).toBe('PATCH')
            expect(JSON.parse(String(request?.body))).toEqual(
              reference
                ? { [bodyKey]: value }
                : Object.hasOwn(generated, key)
                  ? { [bodyKey]: generatedBody }
                  : {}
            )
          }
        }
      }
    )
  })

  it.each([{ price: 123 }, false, 0])(
    'uses one current custom-tool definition for native arguments and execution: %j',
    async (value) => {
      const originalWindow = global.window
      const schema = {
        type: 'function' as const,
        function: {
          description: 'Look up a quote',
          parameters: {
            type: 'object',
            properties: {
              symbol: { type: 'string' },
              unit: { type: 'string' },
              code: { type: 'string' },
              method: { type: 'string' },
              market: { type: 'object', properties: { exchange: { enum: ['NASDAQ'] } } },
            },
            required: ['symbol', 'code', 'method'],
          },
        },
      }
      const savedCode = 'return params.symbol'
      const context = createMockExecutionContext({
        isDeployedContext: false,
        environmentVariables: { SECRET: 'host-value' },
        workflowVariables: { market: 'NASDAQ' },
      })
      yjsMocks.readSavedEntityFieldsForExecution.mockResolvedValue({
        codeText: savedCode,
        schemaText: JSON.stringify(schema),
      })
      dbMocks.orderBy.mockResolvedValue([{ id: 'quote', name: 'Quote' }])
      global.fetch = createMockFetch({
        success: true,
        output: { result: value, stdout: 'private execution envelope' },
      }) as typeof fetch
      try {
        Object.defineProperty(global, 'window', {
          value: undefined,
          writable: true,
          configurable: true,
        })
        const selected = {
          type: 'custom-tool',
          toolId: 'custom_quote',
          title: 'Old quote',
          schema: {
            type: 'function' as const,
            function: {
              description: 'Old quote schema',
              parameters: {
                type: 'object',
                properties: { ticker: { type: 'string' } },
                required: ['ticker'],
              },
            },
          },
          code: 'throw new Error("cached code")',
          params: { unit: 'USD' },
        }
        // biome-ignore lint/complexity/useLiteralKeys: Exercise the production factory without exposing a test-only API.
        const configured = await new AgentBlockHandler()['formatTools']([selected], context)
        yjsMocks.readSavedEntityFieldsForExecution.mockResolvedValue({
          codeText: 'throw new Error("changed during the run")',
          schemaText: JSON.stringify(selected.schema),
        })
        const { tools } = createAgentToolSet(
          configured,
          createMinimalWorkflow().blocks[1],
          context,
          new AbortController()
        )
        let step = 0
        const model = new MastraLanguageModelV2Mock({
          doGenerate: async (options) => ({
            content:
              step++ === 0
                ? [
                    {
                      type: 'tool-call',
                      toolCallId: 'quote-call',
                      toolName: 'custom_quote',
                      input: JSON.stringify({
                        [(options.tools?.[0] as { inputSchema: { required: string[] } }).inputSchema
                          .required[0]]: 'AAPL',
                        code: 'business input',
                        method: 'DELETE',
                      }),
                    },
                  ]
                : [{ type: 'text', text: 'Quote received' }],
            finishReason: step === 1 ? 'tool-calls' : 'stop',
            usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
            warnings: [],
          }),
        })
        await new Agent({ id: 'quote', name: 'Quote', instructions: '', model, tools }).generate(
          'Quote',
          { maxSteps: 2 }
        )
        expect(configured[0].name).toBe('Quote')
        expect(model.doGenerateCalls[0].tools?.[0]).toMatchObject({
          inputSchema: {
            required: schema.function.parameters.required,
            properties: {
              symbol: schema.function.parameters.properties.symbol,
              market: schema.function.parameters.properties.market,
            },
          },
        })
        expect(fetch).toHaveBeenCalledOnce()
        const [url, request] = vi.mocked(fetch).mock.calls[0]
        expect(String(url)).toContain('/api/function/execute')
        expect(request?.method).toBe('POST')
        expect(request?.signal).toBeInstanceOf(AbortSignal)
        expect(JSON.parse(request!.body as string)).toMatchObject({
          code: savedCode,
          schema: schema.function.parameters,
          params: { symbol: 'AAPL', unit: 'USD', code: 'business input', method: 'DELETE' },
          envVars: context.environmentVariables,
          workflowVariables: context.workflowVariables,
          workflowId: context.workflowId,
          userId: context.userId,
          isDeployedContext: false,
          isCustomTool: true,
        })
        expect(yjsMocks.readSavedEntityFieldsForExecution).toHaveBeenCalledExactlyOnceWith(
          'custom_tool',
          'quote',
          context.workspaceId,
          false
        )
        expect(model.doGenerateCalls[1].prompt).toContainEqual(
          expect.objectContaining({
            role: 'tool',
            content: expect.arrayContaining([
              expect.objectContaining({ output: { type: 'json', value } }),
            ]),
          })
        )
      } finally {
        Object.defineProperty(global, 'window', {
          value: originalWindow,
          writable: true,
          configurable: true,
        })
      }
    }
  )

  it('overwrites untrusted Memory context with the actual workflow execution scope', async () => {
    await executeTool(
      'memory_add',
      {
        id: 'chat',
        role: 'user',
        content: 'Hello',
        workflowId: 'untrusted',
        type: 'raw',
        _context: { workflowId: 'untrusted', workspaceId: 'untrusted', userId: 'untrusted' },
      },
      false,
      createMockExecutionContext()
    )
    const call = vi.mocked(fetch).mock.calls.find(([url]) => String(url).includes('/api/memory'))
    expect(call).toBeDefined()
    expect(JSON.parse(call![1]!.body as string)).toEqual({
      key: 'chat',
      type: 'agent',
      workflowId: 'test-workflow',
      data: { role: 'user', content: 'Hello' },
    })
    expect(permissionMocks.checkWorkspaceAccess).toHaveBeenCalledWith('workspace-456', 'user-123')
  })

  it('rejects Memory writes without workspace write access before making a request', async () => {
    permissionMocks.checkWorkspaceAccess.mockResolvedValueOnce({ hasAccess: true, canWrite: false })
    const result = await executeTool(
      'memory_add',
      { id: 'chat', role: 'user', content: 'Hello' },
      false,
      createMockExecutionContext()
    )
    expect(result.success).toBe(false)
    expect(result.error).toContain('requires write access to the workspace')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('should call internal routes directly', async () => {
    // Mock transformResponse for function_execute tool
    const originalFunctionTool = { ...tools.function_execute }
    tools.function_execute = {
      ...tools.function_execute,
      transformResponse: vi.fn().mockResolvedValue({
        success: true,
        output: { result: 'Function executed successfully' },
      }),
    }

    await executeTool('function_execute', {
      code: 'return { result: "hello world" }',
      language: 'javascript',
    })

    // Restore original tool
    tools.function_execute = originalFunctionTool

    // Expect transform response to have been called
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/function/execute'),
      expect.anything()
    )
  })

  it('should sign internal function execution requests with the acting user id', async () => {
    const mockContext = createMockExecutionContext({ userId: 'user-123' })
    const originalWindow = global.window

    Object.defineProperty(global, 'window', {
      value: undefined,
      writable: true,
      configurable: true,
    })

    try {
      await executeTool(
        'function_execute',
        {
          code: 'return { result: "hello world" }',
          language: 'javascript',
        },
        false,
        mockContext
      )
    } finally {
      Object.defineProperty(global, 'window', {
        value: originalWindow,
        writable: true,
        configurable: true,
      })
    }

    expect(vi.mocked(generateInternalToken)).toHaveBeenCalledWith('user-123')
  })

  it.each([false, true])('hydrates post-processing provenance (direct: %s)', async (direct) => {
    const originalTool = (tools as any).test_context_tool
    const postProcess = vi.fn((result) => result)
    const respond = vi.fn().mockResolvedValue({ success: true, output: { result: 'ok' } })
    ;(tools as any).test_context_tool = {
      id: 'test_context_tool',
      name: 'Test Context Tool',
      description: 'Captures execution context',
      version: '1.0.0',
      params: {},
      request: {
        url: 'https://api.example.com/context',
        method: 'GET',
      },
      ...(direct ? { directExecution: respond } : { transformResponse: respond }),
      postProcess,
    }

    try {
      await executeTool(
        'test_context_tool',
        {},
        false,
        createMockExecutionContext({
          submissionSource: 'workflow',
          userId: 'user-123',
          workflowLogId: 'log-1',
        })
      )
    } finally {
      if (originalTool) {
        ;(tools as any).test_context_tool = originalTool
      } else {
        ;(tools as any).test_context_tool = undefined
      }
    }

    expect(postProcess).toHaveBeenCalledExactlyOnceWith(
      expect.any(Object),
      expect.objectContaining({
        _context: expect.objectContaining({
          submissionSource: 'workflow',
          userId: 'user-123',
          workflowId: 'test-workflow',
          workflowLogId: 'log-1',
          workspaceId: 'workspace-456',
        }),
      }),
      expect.any(Function)
    )
  })

  it('fails internal route execution when internal auth cannot be generated', async () => {
    const mockContext = createMockExecutionContext({ userId: 'user-123' })
    const originalWindow = global.window
    vi.mocked(generateInternalToken).mockRejectedValueOnce(new Error('token boom'))

    Object.defineProperty(global, 'window', {
      value: undefined,
      writable: true,
      configurable: true,
    })

    try {
      const result = await executeTool(
        'function_execute',
        {
          code: 'return { result: "hello world" }',
          language: 'javascript',
        },
        false,
        mockContext
      )

      expect(result.success).toBe(false)
      expect(result.error).toBe('token boom')
      expect(global.fetch).not.toHaveBeenCalled()
    } finally {
      Object.defineProperty(global, 'window', {
        value: originalWindow,
        writable: true,
        configurable: true,
      })
    }
  })

  it('fails credential token lookup before fetch when internal auth cannot be generated', async () => {
    const mockContext = createMockExecutionContext({ userId: 'user-123' })
    const originalWindow = global.window
    const originalTool = (tools as any).test_credential_tool
    vi.mocked(generateInternalToken).mockRejectedValueOnce(new Error('token boom'))
    ;(tools as any).test_credential_tool = {
      id: 'test_credential_tool',
      name: 'Test Credential Tool',
      description: 'A test tool that needs an OAuth credential token',
      version: '1.0.0',
      params: {},
      request: {
        url: '/api/tools/gmail/send',
        method: 'GET',
        headers: () => ({ 'Content-Type': 'application/json' }),
      },
    }

    Object.defineProperty(global, 'window', {
      value: undefined,
      writable: true,
      configurable: true,
    })

    try {
      const result = await executeTool(
        'test_credential_tool',
        { credential: 'credential-1' },
        false,
        mockContext
      )

      expect(result.success).toBe(false)
      expect(result.error).toContain('Failed to obtain credential for tool test_credential_tool')
      expect(result.error).toContain('token boom')
      expect(global.fetch).not.toHaveBeenCalled()
    } finally {
      if (originalTool) {
        ;(tools as any).test_credential_tool = originalTool
      } else {
        Reflect.deleteProperty(tools as any, 'test_credential_tool')
      }
      Object.defineProperty(global, 'window', {
        value: originalWindow,
        writable: true,
        configurable: true,
      })
    }
  })

  it('injects a required hidden OAuth token using workflow-scoped auth without user context', async () => {
    const mockContext = createMockExecutionContext({ userId: undefined })
    const originalWindow = global.window
    const originalTool = (tools as any).test_credential_tool
    const headers = vi.fn(() => ({ 'Content-Type': 'application/json' }))
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ accessToken: 'oauth-token' }))
    ;(tools as any).test_credential_tool = {
      id: 'test_credential_tool',
      name: 'Test Credential Tool',
      description: 'A test tool that needs an OAuth credential token',
      version: '1.0.0',
      params: { accessToken: { type: 'string', required: true, visibility: 'hidden' } },
      request: {
        url: '/api/tools/gmail/send',
        method: 'GET',
        headers,
      },
    }

    Object.defineProperty(global, 'window', {
      value: undefined,
      writable: true,
      configurable: true,
    })

    try {
      const result = await executeTool(
        'test_credential_tool',
        { credential: 'credential-1', _context: { toolExecutionId: 'agent-1' } },
        false,
        mockContext
      )

      expect(result.success).toBe(true)
      expect(headers).toHaveBeenCalledWith(expect.objectContaining({ accessToken: 'oauth-token' }))
      const workflowExecution = {
        source: 'workflow_block',
        parentWorkflowId: 'test-workflow',
        parentBlockId: 'agent-1',
      }
      expect(vi.mocked(generateInternalToken)).toHaveBeenNthCalledWith(1, undefined, {
        workflowExecution,
      })
      expect(vi.mocked(generateInternalToken)).toHaveBeenNthCalledWith(2, undefined, {
        workflowExecution,
      })
      expect(global.fetch).toHaveBeenCalledWith(
        'http://localhost:3000/api/auth/oauth/token',
        expect.objectContaining({
          body: JSON.stringify({
            credentialId: 'credential-1',
            workflowId: 'test-workflow',
            workspaceId: 'workspace-456',
          }),
        })
      )
    } finally {
      if (originalTool) {
        ;(tools as any).test_credential_tool = originalTool
      } else {
        Reflect.deleteProperty(tools as any, 'test_credential_tool')
      }
      Object.defineProperty(global, 'window', {
        value: originalWindow,
        writable: true,
        configurable: true,
      })
    }
  })

  it('should load skill content from workspace storage', async () => {
    const skillLoaderTool = buildLoadSkillTool('tradinggoose_internal_load_skill', [
      {
        id: 'skill-1',
        name: 'market-research',
        description: 'Research the market before acting',
      },
    ])
    yjsMocks.readSavedEntityFieldsForExecution.mockResolvedValueOnce({
      id: 'skill-1',
      name: 'market-research',
      description: 'Research the market before acting',
      content: 'Investigate the market and summarize the setup.',
    })

    global.fetch = Object.assign(
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            success: true,
            output: { result: 'Direct request successful' },
          }),
        headers: {
          get: () => 'application/json',
          forEach: () => {},
        },
        clone: function () {
          return { ...this }
        },
      }),
      { preconnect: vi.fn() }
    ) as typeof fetch

    const result = await executeTool(
      skillLoaderTool.id,
      {
        ...skillLoaderTool.params,
        skill_id: 'skill-1',
      },
      false,
      createMockExecutionContext()
    )

    expect(result.success).toBe(true)
    expect(result.output).toEqual({
      content: 'Investigate the market and summarize the setup.',
    })
    expect(global.fetch).not.toHaveBeenCalled()
  })

  it('should return a scoped error when selected skill content is missing', async () => {
    const skillLoaderTool = buildLoadSkillTool('tradinggoose_internal_load_skill', [
      {
        id: 'deleted-skill',
        name: 'deleted',
        description: 'Deleted skill',
      },
    ])

    const result = await executeTool(
      skillLoaderTool.id,
      {
        ...skillLoaderTool.params,
        skill_id: 'deleted-skill',
      },
      false,
      createMockExecutionContext()
    )

    expect(result.success).toBe(false)
    expect(result.error).toContain('was not found')
    expect(global.fetch).not.toHaveBeenCalled()
  })

  it('should handle non-existent tool', async () => {
    // Create the mock with a matching implementation
    vi.spyOn(console, 'error').mockImplementation(() => {})

    const result = await executeTool('non_existent_tool', {})

    // Expect failure
    expect(result.success).toBe(false)
    expect(result.error).toContain('Tool not found')

    vi.restoreAllMocks()
  })

  it('should handle errors from tools', async () => {
    // Mock a failed response
    global.fetch = Object.assign(
      vi.fn().mockImplementation(async () => {
        return {
          ok: false,
          status: 400,
          json: () =>
            Promise.resolve({
              error: 'Bad request',
            }),
        }
      }),
      { preconnect: vi.fn() }
    ) as typeof fetch

    const result = await executeTool('http_request', {
      url: 'https://api.example.com/data',
      method: 'GET',
    })

    expect(result.success).toBe(false)
    expect(result.error).toBeDefined()
    expect(result.timing).toBeDefined()
  })

  it.each([
    ['application/json', 200, 'Stop'],
    ['text/plain', 200, 'Stop'],
    ['application/json', 503, 'Stop'],
    ['text/plain', 200, 'timeout'],
  ] as const)(
    'keeps cancellation connected through the %s body (HTTP %i, %s)',
    async (type, status, cause) => {
      const source = new AbortController()
      const remove = vi.spyOn(source.signal, 'removeEventListener')
      let reading!: () => void
      const bodyRead = new Promise<void>((resolve) => {
        reading = resolve
      })
      vi.mocked(fetch).mockImplementationOnce(async (_url, options) => {
        const signal = options!.signal!
        const body = new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              reading()
              signal.addEventListener('abort', () => controller.error(signal.reason), {
                once: true,
              })
            },
          },
          { highWaterMark: 0 }
        )
        return new Response(body, { status, headers: { 'content-type': type } })
      })
      const pending = executeTool(
        'http_request',
        { url: 'https://api.example.com/held', timeout: cause === 'timeout' ? 40 : 5000 },
        false,
        undefined,
        { signal: source.signal }
      )
      await bodyRead
      expect(remove).not.toHaveBeenCalled()
      if (cause === 'Stop') source.abort(new Error('Stopped during body'))
      await expect(pending).resolves.toMatchObject({
        success: false,
        error: cause === 'timeout' ? 'Request timed out after 40ms' : 'Aborted',
      })
      expect(remove).toHaveBeenCalledWith('abort', expect.any(Function))
    }
  )

  it('waits for an already running HTTP transformation and suppresses its late output', async () => {
    const source = new AbortController()
    const remove = vi.spyOn(source.signal, 'removeEventListener')
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const transform = vi
      .spyOn(tools.http_request, 'transformResponse')
      .mockImplementationOnce(async () => {
        await held
        return { success: true, output: { data: 'late', status: 200, headers: {} } }
      })
    const settled = vi.fn()
    try {
      const pending = executeTool(
        'http_request',
        { url: 'https://api.example.com/held', timeout: 5000 },
        false,
        undefined,
        { signal: source.signal }
      ).then((result) => {
        settled(result)
        return result
      })
      await vi.waitFor(() => expect(transform).toHaveBeenCalledOnce())
      source.abort(new Error('Stopped during transform'))
      await Promise.resolve()
      expect(settled).not.toHaveBeenCalled()
      expect(remove).not.toHaveBeenCalled()
      release()
      const result = await pending
      expect(result).toMatchObject({ success: false, error: 'Aborted' })
      expect(result.output).toEqual({})
      expect(remove).toHaveBeenCalledWith('abort', expect.any(Function))
    } finally {
      release()
      transform.mockRestore()
    }
  })

  it('should add timing information to results', async () => {
    const result = await executeTool('http_request', {
      url: 'https://api.example.com/data',
    })

    expect(result.timing).toBeDefined()
    expect(result.timing?.startTime).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
    expect(result.timing?.endTime).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
    expect(result.timing?.duration).toBeGreaterThanOrEqual(0)
  })
})

describe('Automatic Internal Route Detection', () => {
  let cleanupEnvVars: () => void

  beforeEach(() => {
    process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3000'
    cleanupEnvVars = mockEnvironmentVariables({
      NEXT_PUBLIC_APP_URL: 'http://localhost:3000',
    })
  })

  afterEach(() => {
    vi.resetAllMocks()
    cleanupEnvVars()
  })

  it.each<{
    name: string
    url: ToolConfig['request']['url']
    method: 'GET' | 'POST'
    params: ToolConfig['params']
    input: Record<string, any>
    expectedUrl: string
  }>([
    {
      name: 'static internal',
      url: '/api/test/endpoint',
      method: 'POST',
      params: {},
      input: {},
      expectedUrl: 'http://localhost:3000/api/test/endpoint',
    },
    {
      name: 'static external',
      url: 'https://api.example.com/endpoint',
      method: 'GET',
      params: {},
      input: {},
      expectedUrl: 'https://api.example.com/endpoint',
    },
    {
      name: 'dynamic internal',
      url: (params: Record<string, any>) => `/api/resources/${params.resourceId}?filter=active`,
      method: 'GET',
      params: { resourceId: { type: 'string', required: true } },
      input: { resourceId: '123', _context: { workspaceId: 'workspace-1' } },
      expectedUrl: 'http://localhost:3000/api/resources/123?filter=active&workspaceId=workspace-1',
    },
    {
      name: 'dynamic external',
      url: (params: Record<string, any>) => `https://api.external.com/${params.endpoint}`,
      method: 'GET',
      params: { endpoint: { type: 'string', required: true } },
      input: { endpoint: 'users' },
      expectedUrl: 'https://api.external.com/users',
    },
  ])('dispatches $name routes directly', async ({ url, method, params, input, expectedUrl }) => {
    const internal = expectedUrl.startsWith('http://localhost:3000/')
    const output = { result: 'Route success' }
    const transformResponse = vi.fn().mockResolvedValue({ success: true, output })
    tools.test_route = {
      id: 'test_route',
      name: 'Test route',
      description: '',
      version: '1.0.0',
      params,
      request: { url, method, headers: () => ({ 'Content-Type': 'application/json' }) },
      ...(internal ? { transformResponse } : {}),
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json(internal ? { success: true, data: 'test' } : { success: true, output })
      )
    )
    try {
      expect(await executeTool('test_route', input)).toMatchObject({ success: true, output })
      expect(fetch).toHaveBeenCalledExactlyOnceWith(expectedUrl, expect.anything())
      expect(transformResponse).toHaveBeenCalledTimes(internal ? 1 : 0)
    } finally {
      Reflect.deleteProperty(tools, 'test_route')
    }
  })
})

describe('Centralized Error Handling', () => {
  let cleanupEnvVars: () => void

  beforeEach(() => {
    process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3000'
    cleanupEnvVars = mockEnvironmentVariables({
      NEXT_PUBLIC_APP_URL: 'http://localhost:3000',
    })
  })

  afterEach(() => {
    vi.resetAllMocks()
    cleanupEnvVars()
  })

  const testErrorFormat = async (errorResponse: unknown, expectedError: string) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(errorResponse, { status: 400, statusText: 'Bad Request' }))
    )

    const result = await executeTool('function_execute', { code: 'return { result: "test" }' })

    expect(result.success).toBe(false)
    expect(result.error).toBe(expectedError)
  }

  it('should extract GraphQL error format (Linear API)', async () => {
    await testErrorFormat({ errors: [{ message: 'Invalid query field' }] }, 'Invalid query field')
  })

  it('should extract X/Twitter API error format', async () => {
    await testErrorFormat({ errors: [{ detail: 'Rate limit exceeded' }] }, 'Rate limit exceeded')
  })

  it('should extract Hunter API error format', async () => {
    await testErrorFormat({ errors: [{ details: 'Invalid API key' }] }, 'Invalid API key')
  })

  it('should extract direct errors array (string)', async () => {
    await testErrorFormat({ errors: ['Network timeout'] }, 'Network timeout')
  })

  it('should extract direct errors array (object)', async () => {
    await testErrorFormat({ errors: [{ message: 'Validation failed' }] }, 'Validation failed')
  })

  it('should extract OAuth error description', async () => {
    await testErrorFormat({ error_description: 'Invalid grant' }, 'Invalid grant')
  })

  it('should extract SOAP fault error', async () => {
    await testErrorFormat({ fault: { faultstring: 'Server unavailable' } }, 'Server unavailable')
  })

  it('should extract simple SOAP faultstring', async () => {
    await testErrorFormat({ faultstring: 'Authentication failed' }, 'Authentication failed')
  })

  it('should extract Notion/Discord message format', async () => {
    await testErrorFormat({ message: 'Page not found' }, 'Page not found')
  })

  it('should extract Airtable error object format', async () => {
    await testErrorFormat({ error: { message: 'Invalid table ID' } }, 'Invalid table ID')
  })

  it('should extract simple error string format', async () => {
    await testErrorFormat({ error: 'Simple error message' }, 'Simple error message')
  })

  it('should fall back to HTTP status when JSON parsing fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('Invalid JSON response', {
            status: 500,
            statusText: 'Internal Server Error',
          })
      )
    )

    const result = await executeTool('function_execute', { code: 'return { result: "test" }' })

    expect(result.success).toBe(false)
    expect(result.error).toBe('Internal Server Error')
  })

  it('should handle complex nested error objects', async () => {
    await testErrorFormat(
      { error: { code: 400, message: 'Complex validation error', details: 'Field X is invalid' } },
      'Complex validation error'
    )
  })

  it('should handle error arrays with multiple entries (take first)', async () => {
    await testErrorFormat(
      { errors: [{ message: 'First error' }, { message: 'Second error' }] },
      'First error'
    )
  })

  it('should stringify complex error objects when no message found', async () => {
    const complexError = { code: 500, type: 'ServerError', context: { requestId: '123' } }
    await testErrorFormat({ error: complexError }, JSON.stringify(complexError))
  })
})

describe('MCP Tool Execution', () => {
  const serverId = '550e8400-e29b-41d4-a716-446655440000'
  const output = { content: [{ type: 'text', text: 'MCP result' }] }
  let cleanupEnvVars: () => void

  beforeEach(() => {
    cleanupEnvVars = mockEnvironmentVariables({ NEXT_PUBLIC_APP_URL: 'http://localhost:3000' })
    vi.mocked(generateInternalToken).mockResolvedValue('mock-internal-token')
    vi.stubGlobal('fetch', createMockFetch({ success: true, data: { success: true, output } }))
  })
  afterEach(() => {
    vi.resetAllMocks()
    vi.unstubAllGlobals()
    cleanupEnvVars()
  })

  it('executes the canonical MCP response with authenticated workflow scope', async () => {
    vi.stubGlobal('window', undefined)
    const result = await executeTool(
      'mcp',
      { serverId, toolName: 'list_files', arguments: { path: '/test' } },
      false,
      createMockExecutionContext({ isDeployedContext: false })
    )
    expect(result).toMatchObject({
      success: true,
      output,
      timing: { duration: expect.any(Number) },
    })
    expect(generateInternalToken).toHaveBeenCalledWith('user-123')
    expect(fetch).toHaveBeenCalledWith(
      'http://localhost:3000/api/mcp/tools/execute',
      expect.objectContaining({
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer mock-internal-token',
        },
      })
    )
    expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string)).toEqual({
      serverId,
      toolName: 'list_files',
      arguments: { path: '/test' },
      workspaceId: 'workspace-456',
      workflowId: 'test-workflow',
      isDeployedContext: false,
    })
  })

  it('preserves UUID server and hyphenated tool identities through native Agent dispatch', async () => {
    const target = {
      serverId: '550e8400-e29b-41d4-a716-446655440000',
      toolName: 'search-with-hyphens',
    }
    const args = {
      serverId: 'business-server',
      toolName: 'business-tool',
      arguments: 'business input',
      _context: { userId: 'business-user' },
    }
    const id = createMcpToolId(target.serverId, target.toolName)
    const context = createMockExecutionContext()
    const { tools } = createAgentToolSet(
      [
        {
          id,
          mcp: target,
          configuredParamIds: [],
          description: 'Search',
          parameters: {
            type: 'object',
            properties: {
              serverId: { type: 'string' },
              toolName: { type: 'string' },
              arguments: { type: 'string' },
              _context: { type: 'object' },
            },
          },
        },
      ],
      createMinimalWorkflow().blocks[1],
      context,
      new AbortController()
    )
    let step = 0
    const model = new MastraLanguageModelV2Mock({
      doGenerate: async () => ({
        content:
          step++ === 0
            ? [
                {
                  type: 'tool-call',
                  toolCallId: 'search-call',
                  toolName: id,
                  input: JSON.stringify(args),
                },
              ]
            : [{ type: 'text', text: 'Found it' }],
        finishReason: step === 1 ? 'tool-calls' : 'stop',
        usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
        warnings: [],
      }),
    })
    const result = await new Agent({
      id: 'uuid-mcp',
      name: 'UUID MCP',
      instructions: '',
      model,
      tools,
    }).generate('Search', { maxSteps: 2 })
    expect(result.text).toBe('Found it')
    expect(fetch).toHaveBeenCalledOnce()
    expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string)).toMatchObject({
      ...target,
      arguments: args,
      workspaceId: context.workspaceId,
      workflowId: context.workflowId,
    })
  })

  it('dispatches a direct MCP block with the same UUID target contract', async () => {
    const { McpBlock } = await import('@/blocks/blocks/mcp')
    vi.mocked(getBlock).mockReturnValueOnce(McpBlock)
    const inputs = { server: serverId, tool: 'search-with-hyphens', arguments: { query: 'Goose' } }
    const result = await new GenericBlockHandler().execute(
      {
        id: 'direct-mcp',
        position: { x: 0, y: 0 },
        config: { tool: McpBlock.tools!.config!.tool!(inputs), params: {} },
        metadata: { id: 'mcp', name: 'MCP', description: '', category: 'tools', color: '' },
        inputs: {},
        outputs: {},
        enabled: true,
      },
      inputs,
      createMockExecutionContext()
    )
    expect(result).toEqual(output)
    expect(fetch).toHaveBeenCalledOnce()
    expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string)).toMatchObject({
      serverId,
      toolName: inputs.tool,
      arguments: inputs.arguments,
    })
  })

  it('preserves hyphens in canonical MCP tool identities', async () => {
    const result = await executeTool(
      'mcp',
      { serverId, toolName: 'complex-tool-name', arguments: { param: 'value' } },
      false,
      createMockExecutionContext()
    )
    expect(result.success).toBe(true)
    expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string)).toMatchObject({
      serverId,
      toolName: 'complex-tool-name',
      arguments: { param: 'value' },
    })
  })

  it.each([false, true])(
    'keeps application arguments separate from Studio scope (JSON=%s)',
    async (json) => {
      const args = {
        query: 'search term',
        arguments: 'application input',
        _context: { userId: 'application user' },
        serverId: 'application server',
      }
      const result = await executeTool(
        'mcp',
        { serverId, toolName: 'search', arguments: json ? JSON.stringify(args) : args },
        false,
        createMockExecutionContext()
      )
      expect(result).toMatchObject({ success: true, output })
      expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string)).toMatchObject({
        arguments: args,
        serverId,
        workspaceId: 'workspace-456',
        workflowId: 'test-workflow',
      })
    }
  )

  it('forwards native cancellation to the shared MCP request', async () => {
    const controller = new AbortController()
    let observedSignal: AbortSignal | undefined
    vi.mocked(fetch).mockImplementation(
      (_url, options) =>
        new Promise((_resolve, reject) => {
          observedSignal = options!.signal as AbortSignal
          observedSignal.addEventListener('abort', () => reject(observedSignal!.reason), {
            once: true,
          })
          controller.abort(new Error('MCP cancelled'))
        })
    )
    const result = await executeTool(
      'mcp',
      { serverId, toolName: 'search', arguments: {} },
      false,
      createMockExecutionContext(),
      { signal: controller.signal }
    )
    expect(observedSignal).toBe(controller.signal)
    expect(result).toMatchObject({ success: false, error: 'MCP cancelled' })
  })

  it('rejects revoked workspace access before an MCP request', async () => {
    permissionMocks.checkWorkspaceAccess.mockResolvedValueOnce({
      hasAccess: false,
      canWrite: false,
    })
    const result = await executeTool(
      'mcp',
      { serverId, toolName: 'search', arguments: {} },
      false,
      createMockExecutionContext()
    )
    expect(result.error).toContain('requires read access')
    expect(result.success).toBe(false)
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each(['{', '[]', 'null', '"scalar"'])(
    'rejects invalid MCP arguments %s before execution',
    async (args) => {
      const result = await executeTool(
        'mcp',
        { serverId, toolName: 'search', arguments: args },
        false,
        createMockExecutionContext()
      )
      expect(result.success).toBe(false)
      expect(fetch).not.toHaveBeenCalled()
    }
  )

  it.each([{ output }, { data: output }, { data: null }])(
    'rejects noncanonical successful response %j',
    async (response) => {
      vi.mocked(fetch).mockResolvedValue(Response.json({ success: true, ...response }))
      const result = await executeTool(
        'mcp',
        { serverId, toolName: 'search', arguments: {} },
        false,
        createMockExecutionContext()
      )
      expect(result).toMatchObject({ success: false, error: 'Invalid MCP execution response' })
    }
  )

  it('requires workspace execution context', async () => {
    const result = await executeTool('mcp', { serverId, toolName: 'test_tool', arguments: {} })
    expect(result.success).toBe(false)
    expect(result.error).toContain('requires workspace execution context')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('fails before HTTP execution when internal authentication cannot be generated', async () => {
    vi.stubGlobal('window', undefined)
    vi.mocked(generateInternalToken).mockRejectedValueOnce(
      new Error('Internal authentication failed')
    )
    const result = await executeTool(
      'mcp',
      { serverId, toolName: 'search', arguments: {} },
      false,
      createMockExecutionContext()
    )
    expect(result).toMatchObject({ success: false, error: 'Internal authentication failed' })
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each(['http', 'network'])('returns the MCP %s error with timing', async (kind) => {
    if (kind === 'http')
      vi.mocked(fetch).mockResolvedValue(
        Response.json({ success: false, error: 'Tool not found on server' }, { status: 404 })
      )
    else vi.mocked(fetch).mockRejectedValue(new Error('Network error'))
    const result = await executeTool(
      'mcp',
      { serverId, toolName: 'search', arguments: {} },
      false,
      createMockExecutionContext()
    )
    expect(result).toMatchObject({
      success: false,
      error: kind === 'http' ? 'Tool not found on server' : 'Network error',
      timing: { duration: expect.any(Number) },
    })
  })

  it.each(['vision_tool', 'llm_chat', 'guardrails_validate', 'openai_embeddings'])(
    'preserves failed native accounting through HTTP execution for %s',
    async (toolId) => {
      const accounting = {
        model: 'openai/gpt-4o',
        tokens: { total: 20 },
        cost: { status: 'partial', availableTotal: 0.002 },
      }
      vi.mocked(fetch).mockResolvedValue(
        Response.json(
          { success: false, error: 'generation aborted', ...accounting },
          { status: 500 }
        )
      )
      const result = await executeTool(
        toolId,
        {
          model: 'openai/gpt-4o',
          context: 'hello',
          imageUrl: 'https://example.com/image.png',
          input: 'hello',
          validationType: 'hallucination',
          apiKey: 'request-key',
        },
        false,
        createMockExecutionContext()
      )
      expect(result.success).toBe(false)
      expect(result.output).toMatchObject(accounting)
      expect(result.error).toContain('generation aborted')
    }
  )
})
