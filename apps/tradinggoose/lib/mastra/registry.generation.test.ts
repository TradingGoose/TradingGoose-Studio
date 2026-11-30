import { getCatalogThinkingLevels } from '@mastra/code-sdk/thinking-catalog'
import { EMBEDDING_MODELS } from '@mastra/core/llm'
import { providers as modelCatalog } from '@opencode-ai/models/snapshot'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { managedServices } from './__test-utils__/managed-services'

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

beforeEach(() => {
  auth.mockResolvedValue({ success: true })
  managedServices.credentials.openai = { defaultApiKey: 'managed-openai-secret' }
})
afterEach(() => {
  expect(managedServices.readConfig).not.toHaveBeenCalled()
  vi.restoreAllMocks()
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
    ['openrouter/openai/gpt-audio', true],
    ['openrouter/openai/gpt-audio-mini', true],
    ['edenai/openai/gpt-5-search-api', true],
    ['merge-gateway/openai/gpt-5-search-api', true],
    ['merge-gateway/openai/gpt-audio', true],
    ['merge-gateway/openai/gpt-audio-mini', true],
    ['nano-gpt/gemini-3-pro-image-preview', false],
    ['kilo/openai/gpt-audio', true],
    ['kilo/openai/gpt-audio-mini', true],
  ] as const) {
    const separator = id.indexOf('/')
    expect(modelCatalog[id.slice(0, separator)].models[id.slice(separator + 1)]).toMatchObject({
      type: 'chat',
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
    expect(
      generation.find((entry) => entry.id === id)?.reasoningOptions?.[0]?.values ?? []
    ).toEqual(getCatalogThinkingLevels(id).filter((level) => level !== 'off'))
  }
})

it('excludes unsupported gateways and insufficient native v1 metadata from generation', async () => {
  const generation = new Set(
    (await getModelRegistry()).providers.flatMap(({ models }) => models.map(({ id }) => id))
  )
  const excluded = new Set([
    'netlify/openai/gpt-image-1.5',
    'netlify/openai/gpt-4.1',
    'google/lyria-3-clip-preview',
    'google/lyria-3-pro-preview',
    'openrouter/google/lyria-3-clip-preview',
    'poe/google/lyria',
    'nvidia/nvidia/synthetic-video-detector',
    'openai/gpt-image-1.5',
    'google/gemini-embedding-2',
    'google/deep-research-preview-04-2026',
    'google/deep-research-max-preview-04-2026',
    'tinfoil/nomic-embed-text',
    'openai/gpt-5',
    'google/gemini-2.5-pro',
    'openai/text-embedding-3-small-unlisted',
    'gpt-4.1',
  ])
  for (const id of excluded) {
    expect(generation.has(id)).toBe(false)
    await expect(assertListedModel(id)).rejects.toThrowError(
      expect.objectContaining({ status: 400 })
    )
  }
  expect(excluded).toContain('openai/gpt-image-1.5')
  expect(excluded).toContain('google/gemini-embedding-2')
})

it('serves native generation and embedding discovery without exposing credentials', async () => {
  const response = await GET(new NextRequest('http://localhost/api/models'))
  expect(response.status).toBe(200)
  const body = await response.json()
  expect(body).toEqual(await getModelRegistry())
  expect(JSON.stringify(body)).not.toMatch(/not-contacted|apiKey|headers/)
  const embeddingResponse = await GET(new NextRequest('http://localhost/api/models?type=embedding'))
  expect(await embeddingResponse.json()).toEqual({ models: await getEmbeddingModelRegistry() })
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
