import { managedServices } from '@/lib/mastra/__test-utils__/managed-services'
import type { NativeModelConnection } from '@/lib/mastra/connections'

vi.mock('@opencode-ai/models/snapshot', async (importOriginal) => {
  const native = await importOriginal<typeof import('@opencode-ai/models/snapshot')>()
  const providers = { ...native.providers }
  // Execution fixtures declare admission metadata independently of installed catalog gaps.
  for (const [provider, model] of [
    ['openai', 'gpt-4o'],
    ['anthropic', 'claude-opus-4-6'],
  ] as const) {
    providers[provider] = {
      ...providers[provider],
      models: {
        ...providers[provider].models,
        [model]: { ...providers[provider].models[model], type: 'chat' },
      },
    }
  }
  return { ...native, providers }
})

vi.mock('@/lib/mastra/native-reasoning', async (original) => ({
  ...(await original<typeof import('@/lib/mastra/native-reasoning')>()),
  createNativeModel: (connection: NativeModelConnection) => connection,
}))
vi.mock('undici/index.js', async (original) => ({
  ...(await original<typeof import('undici/index.js')>()),
  fetch: (...args: unknown[]) => mocks.mediaFetch(...args),
}))
vi.mock('@/lib/mastra/usage-processors', () => ({
  usageProcessors: async (scope: unknown) => {
    mocks.finance(scope)
    return {
      inputProcessors: [],
      outputProcessors: [],
      getUsage: () => mocks.usage(),
      getCost: () => mocks.cost(),
      verifyComplete: async () => {},
    }
  },
}))
vi.mock('@/lib/mastra/runtime', () => ({ getMastra: async () => undefined }))

/** @vitest-environment node */
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  owner: vi.fn(),
  access: vi.fn(),
  finance: vi.fn(),
  generate: vi.fn(),
  configurations: [] as Array<Record<string, any>>,
  processFile: vi.fn(),
  download: vi.fn(),
  usage: vi.fn(),
  cost: vi.fn(),
  mediaFetch: vi.fn(),
}))
vi.mock('@mastra/core/agent', () => ({
  Agent: class {
    constructor(config: Record<string, any>) {
      mocks.configurations.push(config)
    }
    generate(...args: unknown[]) {
      return mocks.generate(...args)
    }
  },
}))
vi.mock('@/lib/auth/hybrid', () => ({ checkHybridAuth: mocks.auth }))
vi.mock('@/lib/auth/workflow-scope', () => ({ authorizeWorkflowScope: mocks.owner }))
vi.mock('@/lib/permissions/utils', () => ({ checkWorkspaceAccess: mocks.access }))
vi.mock('@/lib/uploads/utils/file-processing', () => ({
  processSingleFileToUserFile: mocks.processFile,
  downloadFileFromStorage: mocks.download,
}))
vi.mock('@/lib/logs/console/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}))
vi.mock('@/lib/utils', () => ({ generateRequestId: () => crypto.randomUUID() }))

import { POST } from './route'

function request(body: Record<string, unknown>, query = '') {
  return new NextRequest(`http://localhost/api/tools/vision/analyze${query}`, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json' },
  })
}

beforeEach(() => {
  managedServices.credentials.openai = { defaultApiKey: 'fixture-key' }
  vi.clearAllMocks()
  mocks.cost.mockReset().mockReturnValue({ status: 'unavailable' })
  mocks.usage.mockReset().mockReturnValue({ inputTokens: 12, outputTokens: 3, totalTokens: 15 })
  mocks.configurations.length = 0
  mocks.auth.mockResolvedValue({ success: true, userId: 'user-1', workspaceId: 'workspace-1' })
  mocks.owner.mockImplementation(async (_auth, workflowId: string) => ({
    ok: true,
    userId: 'user-1',
    workflowId,
    workspaceId: workflowId === 'workflow-b' ? 'workspace-b' : 'workspace-1',
  }))
  mocks.access.mockResolvedValue({ hasAccess: true })
  mocks.generate.mockResolvedValue({
    finishReason: 'stop',
    text: 'A goose',
    usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 },
  })
  mocks.mediaFetch.mockImplementation(
    async () =>
      new Response(new Uint8Array(Buffer.from('source image bytes')), {
        headers: { 'content-type': 'image/png' },
      })
  )
  vi.stubGlobal('fetch', mocks.mediaFetch)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('native Vision input and authorization', () => {
  it.each([undefined, '', null])(
    'requires an explicit nonempty model %j before execution',
    async (model) => {
      const response = await POST(request({ model, imageUrl: 'https://example.com/image.png' }))
      expect(response.status).toBe(400)
      expect(managedServices.readConfig).not.toHaveBeenCalled()
      expect(mocks.mediaFetch).not.toHaveBeenCalled()
      expect(mocks.processFile).not.toHaveBeenCalled()
      expect(mocks.download).not.toHaveBeenCalled()
      expect(mocks.finance).not.toHaveBeenCalled()
      expect(mocks.generate).not.toHaveBeenCalled()
      expect(mocks.configurations).toEqual([])
    }
  )

  it.each([
    '?workflowId=',
    '?workspaceId=%20',
    '?workflowId=a&workflowId=b',
    '?workspaceId=a&workspaceId=a',
  ])('refuses malformed query scope %s before finance, uploads or model contact', async (query) => {
    const response = await POST(
      request({ model: 'openai/gpt-4o', imageFile: { name: 'image.png' } }, query)
    )
    expect(response.status).toBe(400)
    expect(mocks.finance).not.toHaveBeenCalled()
    expect(mocks.processFile).not.toHaveBeenCalled()
    expect(mocks.generate).not.toHaveBeenCalled()
  })

  it('refuses a workspace API key conflict before contact instead of replacing its authority', async () => {
    const response = await POST(
      request(
        { model: 'openai/gpt-4o', imageUrl: 'https://example.com/image.png' },
        '?workspaceId=other'
      )
    )
    expect(response.status).toBe(403)
    expect(mocks.finance).not.toHaveBeenCalled()
    expect(mocks.generate).not.toHaveBeenCalled()
  })

  it.each([
    ['?workflowId=%20workflow-b%20&workspaceId=%20workspace-b%20', 'workflow-b', 'workspace-b'],
    ['', undefined, undefined],
  ])(
    'retains normalized query or genuinely personal scope %s',
    async (query, workflowId, workspaceId) => {
      mocks.auth.mockResolvedValue({ success: true, userId: 'user-1', authType: 'internal' })
      const response = await POST(
        request({ model: 'openai/gpt-4o', imageUrl: 'https://example.com/image.png' }, query)
      )
      expect(response.status).toBe(200)
      expect(mocks.finance).toHaveBeenCalledWith(
        expect.objectContaining({
          actorUserId: 'user-1',
          workflowId,
          workspaceId,
          purpose: 'vision',
          signal: expect.any(AbortSignal),
        })
      )
    }
  )

  it('retains matching authoritative API key and query workspace with workflow provenance', async () => {
    const response = await POST(
      request(
        { model: 'openai/gpt-4o', imageUrl: 'https://example.com/image.png' },
        '?workspaceId=workspace-1&workflowId=workflow-1'
      )
    )
    expect(response.status).toBe(200)
    expect(mocks.finance).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: 'user-1',
        workspaceId: 'workspace-1',
        workflowId: 'workflow-1',
      })
    )
  })

  it.each(['workspace', 'workflow', 'workflow-workspace-mismatch'])(
    'denies unauthorized %s scope before media, admission or inference',
    async (scope) => {
      if (scope === 'workspace') mocks.access.mockResolvedValue({ hasAccess: false })
      else if (scope === 'workflow')
        mocks.owner.mockResolvedValue({ ok: false, error: 'Workflow access denied', status: 403 })
      else
        mocks.owner.mockResolvedValue({
          ok: true,
          userId: 'user-1',
          workflowId: 'workflow-1',
          workspaceId: 'other-workspace',
        })
      const response = await POST(
        request(
          { model: 'openai/gpt-4o', imageUrl: 'https://example.com/image.png' },
          scope === 'workspace' ? '' : '?workflowId=workflow-1'
        )
      )
      expect(response.status).toBe(403)
      expect(mocks.mediaFetch).not.toHaveBeenCalled()
      expect(mocks.finance).not.toHaveBeenCalled()
      expect(mocks.generate).not.toHaveBeenCalled()
    }
  )

  it('requires authentication before model or upload execution', async () => {
    mocks.auth.mockResolvedValue({ success: false, error: 'Authentication required' })
    const response = await POST(
      request({ model: 'openai/gpt-4o', imageUrl: 'https://example.com/goose.png' })
    )
    expect(response.status).toBe(401)
    expect(mocks.generate).not.toHaveBeenCalled()
    expect(mocks.download).not.toHaveBeenCalled()
  })

  it('retains canonical Anthropic routing, native messages, prompts and missing dollars', async () => {
    const response = await POST(
      request({
        model: 'anthropic/claude-opus-4-6',
        apiKey: 'request-key',
        imageUrl: 'https://example.com/goose.png',
        prompt: 'Read the sign',
      })
    )
    expect(response.status).toBe(200)
    expect(mocks.configurations[0].model).toEqual({
      providerId: 'anthropic',
      modelId: 'claude-opus-4-6',
      apiKey: 'request-key',
    })
    expect(mocks.generate).toHaveBeenCalledWith(
      [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Read the sign' },
            {
              type: 'image',
              image: Buffer.from('source image bytes'),
              mediaType: undefined,
            },
          ],
        },
      ],
      expect.objectContaining({
        modelSettings: { maxOutputTokens: 1024 },
        abortSignal: expect.any(AbortSignal),
      })
    )
    expect(await response.json()).toMatchObject({
      output: {
        content: 'A goose',
        model: 'anthropic/claude-opus-4-6',
        tokens: { prompt: 12, completion: 3, total: 15 },
        cost: { status: 'unavailable' },
      },
    })
    expect(mocks.usage).toHaveBeenCalled()
    expect(mocks.mediaFetch).toHaveBeenCalledTimes(1)
    expect([...new Headers(mocks.mediaFetch.mock.calls[0][1].headers)]).toEqual([])
  })

  it('preserves upload/storage processing with trusted requester/signal and native bytes', async () => {
    const upload = { id: 'file-1', name: 'goose.png', type: 'image/png' }
    mocks.processFile.mockReturnValue(upload)
    mocks.download.mockResolvedValue(Buffer.from('image bytes'))
    const response = await POST(request({ model: 'openai/gpt-4o', imageFile: upload }))
    expect(response.status).toBe(200)
    expect(mocks.processFile).toHaveBeenCalledWith(upload, expect.any(String), expect.anything())
    expect(mocks.download).toHaveBeenCalledWith(upload, expect.any(String), expect.anything(), {
      actorUserId: 'user-1',
      workspaceId: 'workspace-1',
      signal: expect.any(AbortSignal),
    })
    expect(mocks.generate.mock.calls[0][0][0].content[1]).toEqual({
      type: 'image',
      image: Buffer.from('image bytes'),
      mediaType: 'image/png',
    })
    expect(mocks.mediaFetch).not.toHaveBeenCalled()
  })

  it.each(['/api/files/serve/%252fprivate'])(
    'refuses malformed media %s before finance/model/fetch',
    async (imageUrl) => {
      const response = await POST(
        request({ model: 'openai/gpt-4o', imageUrl, apiKey: 'request-key' })
      )
      expect(response.status).toBe(403)
      expect(mocks.mediaFetch).not.toHaveBeenCalled()
      expect(mocks.finance).not.toHaveBeenCalled()
      expect(mocks.generate).not.toHaveBeenCalled()
      expect(mocks.configurations).toHaveLength(0)
    }
  )

  it('refuses an invalid redirect after canceling its response', async () => {
    const cancel = vi.fn()
    mocks.mediaFetch.mockImplementationOnce(
      async () =>
        new Response(new ReadableStream({ cancel }), {
          status: 302,
          headers: { location: 'file:///private.png' },
        })
    )
    const response = await POST(
      request({ model: 'openai/gpt-4o', imageUrl: 'https://public.fixture/redirect' })
    )
    expect(response.status).toBe(403)
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(mocks.mediaFetch).toHaveBeenCalledTimes(1)
    expect(mocks.finance).not.toHaveBeenCalled()
    expect(mocks.generate).not.toHaveBeenCalled()
  })

  it('cancels a wrong-MIME body and refuses before financial contact', async () => {
    const cancel = vi.fn()
    mocks.mediaFetch.mockImplementationOnce(
      async () =>
        new Response(new ReadableStream({ cancel }), {
          headers: { 'content-type': 'text/plain' },
        })
    )
    const response = await POST(
      request({ model: 'openai/gpt-4o', imageUrl: 'https://public.fixture/not-image' })
    )
    expect(response.status).toBe(400)
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(mocks.finance).not.toHaveBeenCalled()
    expect(mocks.generate).not.toHaveBeenCalled()
  })

  it.each(['gpt-4o', 'unknown/not-a-model'])(
    'rejects incompatible selection %s before inference',
    async (model) => {
      const response = await POST(request({ model, imageUrl: 'https://example.com/image.png' }))
      expect(response.status).toBe(400)
      expect((await response.json()).error).toContain('Select a listed provider/model')
      expect(mocks.generate).not.toHaveBeenCalled()
    }
  )

  it('keeps concurrent request keys isolated', async () => {
    await Promise.all(
      ['one', 'two'].map((apiKey) =>
        POST(request({ apiKey, model: 'openai/gpt-4o', imageUrl: 'https://example.com/goose.png' }))
      )
    )
    expect(mocks.configurations.map((config) => config.model.apiKey).sort()).toEqual(['one', 'two'])
    expect(mocks.configurations[0]).not.toBe(mocks.configurations[1])
  })
})

describe('Vision failure accounting boundary', () => {
  it.each(['aborted', 'abort', 'error'])(
    'rejects native %s outcomes with available usage',
    async (finishReason) => {
      mocks.generate.mockResolvedValue({
        finishReason,
        text: 'partial',
        usage: { totalTokens: 15 },
      })
      const response = await POST(
        request({ model: 'openai/gpt-4o', imageUrl: 'https://example.com/image.png' })
      )
      expect(response.status).toBe(500)
      expect(await response.json()).toMatchObject({
        success: false,
        tokens: { total: 15 },
        cost: { status: 'unavailable' },
      })
    }
  )
  it('retains completed step usage when later generation rejects', async () => {
    mocks.usage.mockReturnValue({ inputTokens: 15, outputTokens: 5, totalTokens: 20 })
    mocks.generate.mockRejectedValue(new Error('later step failed'))
    const response = await POST(
      request({ model: 'openai/gpt-4o', imageUrl: 'https://example.com/image.png' })
    )
    expect(response.status).toBe(500)
    expect(await response.json()).toMatchObject({
      tokens: { prompt: 15, completion: 5, total: 20 },
      cost: { status: 'unavailable' },
    })
  })
  it('rejects a missing native analysis', async () => {
    mocks.generate.mockResolvedValue({ finishReason: 'stop', text: '' })
    const response = await POST(
      request({ model: 'openai/gpt-4o', imageUrl: 'https://example.com/image.png' })
    )
    expect(response.status).toBe(500)
    expect((await response.json()).error).toContain('no analysis')
  })
})

it('refuses insufficient generation metadata before admission or model contact', async () => {
  const model = 'tinfoil/nomic-embed-text'
  const response = await POST(request({ model, imageUrl: 'https://example.com/image.png' }))
  expect(response.status).toBe(400)
  expect(await response.json()).toMatchObject({
    success: false,
    error: expect.stringContaining('Select a listed provider/model'),
  })
  expect(mocks.finance).not.toHaveBeenCalled()
  expect(managedServices.readConfig).not.toHaveBeenCalled()
  expect(mocks.processFile).not.toHaveBeenCalled()
  expect(mocks.download).not.toHaveBeenCalled()
  expect(mocks.generate).not.toHaveBeenCalled()
  expect(mocks.configurations).toEqual([])
  expect(mocks.usage).not.toHaveBeenCalled()
})
