/** @vitest-environment node */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type CopilotSettings, DEFAULT_COPILOT_SETTINGS } from './settings'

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
    { provider: 'openrouter', model: 'openai/gpt-audio' },
    { provider: 'kilo', model: 'openai/gpt-audio-mini' },
  ],
}

describe('server Copilot settings', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetResolvedSystemSettings.mockResolvedValue({ copilot: configured })
    mockResolveSystemServiceConfig.mockResolvedValue({ apiKey: 'openrouter-key' })
  })
  afterEach(() => vi.unstubAllEnvs())

  it('resolves the first configured model with its existing credential', async () => {
    await expect(resolveCopilotModel()).resolves.toEqual({
      providerId: 'openrouter',
      modelId: 'openai/gpt-audio',
      apiKey: 'openrouter-key',
    })
    expect(mockResolveSystemServiceConfig).toHaveBeenCalledWith('openrouter')
    mockGetResolvedSystemSettings.mockResolvedValue({
      copilot: { models: [...configured.models].reverse() },
    })
    mockResolveSystemServiceConfig.mockResolvedValue({ apiKey: 'kilo-key' })
    await expect(resolveCopilotModel()).resolves.toEqual({
      providerId: 'kilo',
      modelId: 'openai/gpt-audio-mini',
      apiKey: 'kilo-key',
    })
    expect(mockResolveSystemServiceConfig).toHaveBeenLastCalledWith('kilo')
  })

  it('resolves the selected provider key and reads fresh keys for subsequent requests', async () => {
    mockResolveSystemServiceConfig
      .mockResolvedValueOnce({ apiKey: 'first-key' })
      .mockResolvedValueOnce({ apiKey: 'rotated-key' })

    await expect(resolveCopilotModel('kilo/openai/gpt-audio-mini')).resolves.toEqual({
      providerId: 'kilo',
      modelId: 'openai/gpt-audio-mini',
      apiKey: 'first-key',
    })
    await expect(resolveCopilotModel('kilo/openai/gpt-audio-mini')).resolves.toEqual({
      providerId: 'kilo',
      modelId: 'openai/gpt-audio-mini',
      apiKey: 'rotated-key',
    })
    expect(mockResolveSystemServiceConfig).toHaveBeenNthCalledWith(2, 'kilo')
    expect(mockGetResolvedSystemSettings).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['unknown-provider', 'future-model'],
    ['openrouter', 'vendor/family/future-model'],
    ['openai', 'gpt-5'],
    ['openai', 'gpt-5.4'],
    ['google', 'gemini-2.5-pro'],
    ['deepseek', 'deepseek-v4-pro'],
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
          { provider: 'openai', model: 'gpt-5' },
          { provider: 'google', model: 'gemini-2.5-pro' },
          { provider: 'deepseek', model: 'deepseek-v4-pro' },
          { provider: 'openrouter', model: 'vendor/family/future-model' },
          { provider: 'unknown-provider', model: 'future-model' },
          configured.models[0],
        ],
      },
    })
    expect(await getPublicCopilotModels()).toEqual({
      models: [
        {
          id: 'kilo/openai/gpt-audio-mini',
          label: 'kilo/openai/gpt-audio-mini',
          reasoningOptions: [],
        },
        {
          id: 'openrouter/openai/gpt-audio',
          label: 'openrouter/openai/gpt-audio',
          reasoningOptions: [],
        },
      ],
    })
    expect(mockResolveSystemServiceConfig).not.toHaveBeenCalled()
  })

  it('keeps credential errors generic and refuses environment fallback when the managed key is missing', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'environment-key')
    mockResolveSystemServiceConfig.mockResolvedValue({})
    await expect(resolveCopilotModel()).rejects.toMatchObject({
      status: 409,
      message: 'The system connection for the selected Copilot model is not configured',
    })
  })

  it('keeps a qualified model usable without levels and rejects an unsupported explicit effort before credential lookup', async () => {
    const model = 'openrouter/openai/gpt-audio'
    await expect(validateCopilotModel(model)).resolves.toEqual({
      model,
      reasoning: undefined,
    })
    await expect(
      resolveCopilotModel(model, { type: 'effort', value: 'low' })
    ).rejects.toMatchObject({ status: 422 })
    expect(mockResolveSystemServiceConfig).not.toHaveBeenCalled()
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
    await expect(resolveCopilotModel('openrouter/openai/gpt-audio')).rejects.toMatchObject({
      status: 422,
    })
    expect(mockResolveSystemServiceConfig).not.toHaveBeenCalled()
  })
})
