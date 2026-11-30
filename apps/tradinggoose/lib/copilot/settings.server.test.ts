/** @vitest-environment node */
import { getAvailableThinkingLevelsForModel } from '@mastra/code-sdk/thinking'
import * as nativeCatalog from '@mastra/core/llm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getReasoningOptions } from '@/lib/mastra/native-reasoning'
import { getModelProviders } from '@/lib/mastra/providers'
import { isLanguageModel } from '@/lib/mastra/registry'
import { type CopilotSettings, DEFAULT_COPILOT_SETTINGS } from './settings'

vi.mock('@mastra/core/llm', { spy: true })
vi.mock('@/lib/mastra/providers', { spy: true })

const { mockGetResolvedSystemSettings, mockResolveSystemServiceConfig } = vi.hoisted(() => ({
  mockGetResolvedSystemSettings: vi.fn(),
  mockResolveSystemServiceConfig: vi.fn(),
}))

vi.mock('@/lib/system-settings/service', () => ({
  getCopilotSettings: async () => (await mockGetResolvedSystemSettings()).copilot,
}))
vi.mock('@/lib/system-services/service', () => ({
  resolveSystemServiceConfig: mockResolveSystemServiceConfig,
}))

import {
  getPublicCopilotModels,
  resolveCopilotModel,
  validateCopilotModel,
} from './settings.server'

const configured: CopilotSettings = {
  models: [
    { provider: 'openai', model: 'gpt-5' },
    { provider: 'deepseek', model: 'deepseek-v4-pro' },
  ],
}

describe('server Copilot settings', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetResolvedSystemSettings.mockResolvedValue({ copilot: configured })
    mockResolveSystemServiceConfig.mockResolvedValue({ defaultApiKey: 'openai-key' })
  })
  afterEach(() => vi.unstubAllEnvs())

  it('resolves the first configured model with its existing credential', async () => {
    await expect(resolveCopilotModel()).resolves.toEqual({
      providerId: 'openai',
      modelId: 'gpt-5',
      apiKey: 'openai-key',
    })
    expect(mockResolveSystemServiceConfig).toHaveBeenCalledWith('openai')
    mockGetResolvedSystemSettings.mockResolvedValue({
      copilot: { models: [...configured.models].reverse() },
    })
    mockResolveSystemServiceConfig.mockResolvedValue({ apiKey: 'deepseek-key' })
    await expect(resolveCopilotModel()).resolves.toEqual({
      providerId: 'deepseek',
      modelId: 'deepseek-v4-pro',
      apiKey: 'deepseek-key',
    })
    expect(mockResolveSystemServiceConfig).toHaveBeenLastCalledWith('deepseek')
  })

  it('resolves the selected provider key and reads fresh keys for subsequent requests', async () => {
    mockResolveSystemServiceConfig
      .mockResolvedValueOnce({ apiKey: 'first-key' })
      .mockResolvedValueOnce({ apiKey: 'rotated-key' })

    await expect(resolveCopilotModel('deepseek/deepseek-v4-pro')).resolves.toEqual({
      providerId: 'deepseek',
      modelId: 'deepseek-v4-pro',
      apiKey: 'first-key',
    })
    await expect(resolveCopilotModel('deepseek/deepseek-v4-pro')).resolves.toEqual({
      providerId: 'deepseek',
      modelId: 'deepseek-v4-pro',
      apiKey: 'rotated-key',
    })
    expect(mockResolveSystemServiceConfig).toHaveBeenNthCalledWith(2, 'deepseek')
    expect(mockGetResolvedSystemSettings).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['unknown-provider', 'future-model'],
    ['openai', 'vendor/family/future-model'],
    ['openai', 'gpt-4o'],
    ['openrouter', 'openai/gpt-audio'],
    ['openai', 'gpt-image-1.5'],
    ['google', 'gemini-embedding-2'],
  ])(
    'rejects the unsupported model %s/%s before resolving credentials',
    async (provider, model) => {
      mockGetResolvedSystemSettings.mockResolvedValue({
        copilot: { models: [{ provider, model }] },
      })
      await expect(resolveCopilotModel()).rejects.toMatchObject({ status: 422 })
      expect(mockResolveSystemServiceConfig).not.toHaveBeenCalled()
    }
  )

  it('projects exact configured identities in order while omitting unavailable models without reading credentials', async () => {
    mockGetResolvedSystemSettings.mockResolvedValue({
      copilot: {
        models: [
          configured.models[1],
          { provider: 'openai', model: 'gpt-4o' },
          { provider: 'google', model: 'gemini-2.5-pro' },
          { provider: 'openrouter', model: 'openai/gpt-audio' },
          { provider: 'openai', model: 'vendor/family/future-model' },
          { provider: 'unknown-provider', model: 'future-model' },
          configured.models[0],
        ],
      },
    })
    expect(await getPublicCopilotModels()).toEqual({
      models: [
        {
          id: 'deepseek/deepseek-v4-pro',
          label: 'deepseek/deepseek-v4-pro',
          reasoningOptions: getReasoningOptions('deepseek/deepseek-v4-pro'),
        },
        {
          id: 'google/gemini-2.5-pro',
          label: 'google/gemini-2.5-pro',
          reasoningOptions: getReasoningOptions('google/gemini-2.5-pro'),
        },
        {
          id: 'openai/gpt-5',
          label: 'openai/gpt-5',
          reasoningOptions: getReasoningOptions('openai/gpt-5'),
        },
      ],
    })
    expect(mockResolveSystemServiceConfig).not.toHaveBeenCalled()
  })

  it('omits published-absence reasoning routes and rejects their SDK fallback before credentials', async () => {
    const model = 'google/gemini-2.5-pro'
    expect(isLanguageModel('google', 'gemini-2.5-pro', true)).toBe(true)
    expect(nativeCatalog.getModelReasoningOptions(model)?.length).toBeGreaterThan(0)
    mockGetResolvedSystemSettings.mockResolvedValue({
      copilot: { models: [{ provider: 'google', model: 'gemini-2.5-pro' }] },
    })
    const published = vi.spyOn(nativeCatalog, 'getModelReasoningOptions').mockReturnValue([])
    try {
      expect(getAvailableThinkingLevelsForModel(model, [])).toEqual(
        expect.arrayContaining(['low', 'high'])
      )
      expect(await getPublicCopilotModels()).toEqual({ models: [] })
      await expect(
        resolveCopilotModel(model, { type: 'effort', value: 'high' })
      ).rejects.toMatchObject({ status: 422 })
      expect(mockResolveSystemServiceConfig).not.toHaveBeenCalled()
    } finally {
      published.mockRestore()
    }
  })

  it('keeps credential errors generic and refuses environment fallback when the managed key is missing', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'environment-key')
    mockResolveSystemServiceConfig.mockResolvedValue({})
    await expect(resolveCopilotModel()).rejects.toMatchObject({
      status: 409,
      message: 'The system connection for the selected Copilot model is not configured',
    })
  })

  it.each(['openai/gpt-5', 'google/gemini-2.5-pro', 'deepseek/deepseek-v4-pro'])(
    'defaults and validates active reasoning for %s before resolving credentials',
    async (model) => {
      const [provider, modelId] = model.split('/')
      mockGetResolvedSystemSettings.mockResolvedValue({
        copilot: { models: [{ provider, model: modelId }] },
      })
      await expect(validateCopilotModel(model)).resolves.toEqual({
        model,
        reasoning: { type: 'effort', value: getReasoningOptions(model)![0].defaultValue },
      })
      await expect(
        resolveCopilotModel(model, { type: 'effort', value: 'off' as never })
      ).rejects.toMatchObject({ status: 422 })
      expect(mockResolveSystemServiceConfig).not.toHaveBeenCalled()
    }
  )

  it('requires exact native membership even when catalog metadata exists', async () => {
    const available = getModelProviders()
    vi.mocked(getModelProviders).mockReturnValueOnce({
      ...available,
      openai: { ...available.openai, models: [] },
    })
    await expect(resolveCopilotModel('openai/gpt-5')).rejects.toMatchObject({ status: 422 })
    expect(mockResolveSystemServiceConfig).not.toHaveBeenCalled()
    vi.mocked(getModelProviders).mockReturnValueOnce({
      ...available,
      openai: { ...available.openai, models: [] },
    })
    expect((await getPublicCopilotModels()).models.map(({ id }) => id)).toEqual([
      'deepseek/deepseek-v4-pro',
    ])
  })

  it('reports an unconfigured Copilot with no built-in fallback', async () => {
    mockGetResolvedSystemSettings.mockResolvedValue({ copilot: DEFAULT_COPILOT_SETTINGS })

    await expect(resolveCopilotModel()).rejects.toMatchObject({ status: 409 })
    expect(mockResolveSystemServiceConfig).not.toHaveBeenCalled()
  })

  it('rejects arbitrary and removed selections before resolving any provider key', async () => {
    await expect(resolveCopilotModel('openrouter/unconfigured-model')).rejects.toMatchObject({
      status: 422,
    })
    mockGetResolvedSystemSettings.mockResolvedValueOnce({
      copilot: {
        models: [configured.models[1]],
      },
    })
    await expect(resolveCopilotModel('openai/gpt-5')).rejects.toMatchObject({
      status: 422,
    })
    expect(mockResolveSystemServiceConfig).not.toHaveBeenCalled()
  })
})
