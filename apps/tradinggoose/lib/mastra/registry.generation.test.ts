import fs from 'node:fs'
import { getAvailableThinkingLevelsForModel } from '@mastra/code-sdk/thinking'
import { getCatalogThinkingLevels } from '@mastra/code-sdk/thinking-catalog'
import * as nativeCatalog from '@mastra/core/llm'
import { EMBEDDING_MODELS } from '@mastra/core/llm'
import { providers as modelCatalog } from '@opencode-ai/models/snapshot'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { getModelOptions, useModelRegistry } from '@/stores/model-registry'
import { managedServices } from './__test-utils__/managed-services'

vi.mock('@mastra/core/llm', { spy: true })

const auth = vi.hoisted(() => vi.fn())
vi.mock('@/lib/auth/hybrid', () => ({ checkSessionOrInternalAuth: auth }))

import { GET } from '@/app/api/models/route'
import * as registry from './registry'
import {
  assertListedEmbeddingModel,
  assertListedModel,
  getEmbeddingModelRegistry,
  getModelRegistry,
} from './registry'

const originalRegistry = useModelRegistry.getState()

beforeEach(() => {
  // A regular file cannot serve as the CLI data directory, even on a writable workstation.
  vi.stubEnv('MASTRA_APP_DATA_DIR', import.meta.filename)
  auth.mockResolvedValue({ success: true })
  managedServices.credentials.openai = { defaultApiKey: 'managed-openai-secret' }
})
afterEach(() => {
  useModelRegistry.setState(originalRegistry)
  expect(managedServices.readConfig).not.toHaveBeenCalled()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

it('excludes every exact installed native embedding identity from generation and keeps embedding access', async () => {
  const generation = new Set(
    (await getModelRegistry()).providers.flatMap(({ models }) => models.map(({ id }) => id))
  )
  const embeddings = await getEmbeddingModelRegistry()
  expect(EMBEDDING_MODELS).not.toHaveLength(0)
  for (const entry of EMBEDDING_MODELS) {
    const id = `${entry.provider}/${entry.id}`
    expect(generation.has(id)).toBe(false)
    await expect(assertListedModel(id)).rejects.toThrowError(
      expect.objectContaining({ status: 400 })
    )
    const embedding = await assertListedEmbeddingModel(id)
    expect(embedding).toEqual({
      id,
      provider: entry.provider,
      dimensions: entry.dimensions,
      maxInputTokens: entry.maxInputTokens,
    })
    expect(embeddings).toContainEqual(embedding)
  }
})

it('retains sufficient native v1 generation identities and capabilities', async () => {
  const generation = (await getModelRegistry()).providers.flatMap(({ models }) => models)
  for (const [id, toolCall] of [
    ['openai/gpt-5', true],
    ['google/gemini-2.5-pro', true],
    ['deepseek/deepseek-v4-pro', true],
    ['openai/gpt-4o', true],
    ['google/lyria-3-clip-preview', false],
    ['google/deep-research-preview-04-2026', true],
    ['google/deep-research-max-preview-04-2026', true],
    ['tinfoil/nomic-embed-text', false],
    ['openrouter/openai/gpt-audio', true],
    ['nano-gpt/gemini-3-pro-image-preview', false],
  ] as const) {
    const separator = id.indexOf('/')
    expect(modelCatalog[id.slice(0, separator)].models[id.slice(separator + 1)]).toMatchObject({
      tool_call: toolCall,
      modalities: {
        input: expect.arrayContaining(['text']),
        output: expect.arrayContaining(['text']),
      },
    })
    await expect(assertListedModel(id)).resolves.toBeUndefined()
    expect(generation).toContainEqual(expect.objectContaining({ id, toolCall }))
    if (toolCall) await expect(assertListedModel(id, true)).resolves.toBeUndefined()
    else await expect(assertListedModel(id, true)).rejects.toMatchObject({ status: 400 })
    const option = generation.find((entry) => entry.id === id)?.reasoningOptions?.[0]
    const activeLevels = getCatalogThinkingLevels(id).filter((level) => level !== 'off')
    expect(option?.values ?? []).toEqual(activeLevels)
    expect(option?.defaultValue).toBe(activeLevels[0])
  }
})

it('preserves an actual published empty reasoning list before SDK fallback', () => {
  const model = 'google/gemini-2.5-flash-image'
  expect(nativeCatalog.getModelReasoningOptions(model)).toEqual([])
  expect(getCatalogThinkingLevels(model)).toEqual(expect.arrayContaining(['low', 'high']))
  expect(registry.getNativeModel(model).reasoningOptions).toEqual([])
})

it('keeps ordinary generation available without advertising unpublished reasoning levels', async () => {
  const model = 'google/gemini-2.5-pro'
  await expect(assertListedModel(model, true)).resolves.toBeUndefined()
  expect(nativeCatalog.getModelReasoningOptions(model)?.length).toBeGreaterThan(0)
  const published = vi.spyOn(nativeCatalog, 'getModelReasoningOptions').mockReturnValue([])
  try {
    expect(getAvailableThinkingLevelsForModel(model, [])).toEqual(
      expect.arrayContaining(['low', 'high'])
    )
    const catalog = await getModelRegistry()
    expect(
      catalog.providers.find(({ id }) => id === 'google')?.models.find(({ id }) => id === model)
        ?.reasoningOptions
    ).toEqual([])
    useModelRegistry.setState(catalog)
    expect(getModelOptions(true).map(({ id }) => id)).not.toContain(model)
    expect(getModelOptions().map(({ id }) => id)).toContain(model)
    await expect(assertListedModel(model, true)).resolves.toBeUndefined()
  } finally {
    published.mockRestore()
  }
})

it('excludes unsupported gateways and insufficient native v1 metadata from generation', async () => {
  const generation = new Set(
    (await getModelRegistry()).providers.flatMap(({ models }) => models.map(({ id }) => id))
  )
  const excluded = [
    'netlify/openai/gpt-image-1.5',
    'netlify/openai/gpt-4.1',
    'poe/google/lyria',
    'nvidia/nvidia/synthetic-video-detector',
    'openai/gpt-image-1.5',
    'google/gemini-embedding-2',
    'openai/text-embedding-3-small-unlisted',
    'gpt-4.1',
  ]
  for (const id of excluded) {
    expect(generation.has(id)).toBe(false)
    await expect(assertListedModel(id)).rejects.toThrowError(
      expect.objectContaining({ status: 400 })
    )
  }
})

it('offers active installed reasoning models to Agent and Copilot editors while preserving ordinary generation', async () => {
  const registry = await getModelRegistry()
  useModelRegistry.setState(registry)
  const choices = getModelOptions(true).map(({ id }) => id)
  expect(choices).toEqual(
    expect.arrayContaining(['openai/gpt-5', 'google/gemini-2.5-pro', 'deepseek/deepseek-v4-pro'])
  )
  expect(choices).not.toContain('openai/gpt-4o')
  expect(choices).not.toContain('openrouter/openai/gpt-audio')
  for (const id of choices) {
    await expect(assertListedModel(id, true)).resolves.toBeUndefined()
    expect(getCatalogThinkingLevels(id).filter((level) => level !== 'off').length).toBeGreaterThan(
      0
    )
  }
  expect(getModelOptions().map(({ id }) => id)).toContain('openai/gpt-4o')
})

it('serves native generation and embedding discovery when directory creation is denied', async () => {
  const mkdir = vi.spyOn(fs, 'mkdirSync').mockImplementation(() => {
    throw Object.assign(new Error('Mastra Code data directory is unavailable'), { code: 'ENOENT' })
  })
  const response = await GET(new NextRequest('http://localhost/api/models'))
  expect(response.status).toBe(200)
  const body = await response.json()
  expect(body).toEqual(await getModelRegistry())
  expect(JSON.stringify(body)).not.toMatch(/not-contacted|apiKey|headers/)
  const embeddingResponse = await GET(new NextRequest('http://localhost/api/models?type=embedding'))
  expect(embeddingResponse.status).toBe(200)
  expect(await embeddingResponse.json()).toEqual({ models: await getEmbeddingModelRegistry() })
  expect(mkdir).not.toHaveBeenCalled()
})

it.each(['', '?type=embedding'])(
  'rejects unauthenticated discovery %s before reading the registry',
  async (query) => {
    const generation = vi.spyOn(registry, 'getModelRegistry')
    const embeddings = vi.spyOn(registry, 'getEmbeddingModelRegistry')
    auth.mockResolvedValue({ success: false })
    expect((await GET(new NextRequest(`http://localhost/api/models${query}`))).status).toBe(401)
    expect(generation).not.toHaveBeenCalled()
    expect(embeddings).not.toHaveBeenCalled()
  }
)
