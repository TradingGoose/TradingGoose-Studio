import { getEncoding } from 'js-tiktoken'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { managedServices } from '@/lib/mastra/__test-utils__/managed-services'
import * as modelRegistry from '@/lib/mastra/registry'
import { useModelRegistry } from '@/stores/model-registry'

const mockGetOAuthProviderAvailability = vi.hoisted(() => vi.fn())

vi.unmock('@/blocks/registry')

vi.mock('@/lib/oauth/oauth.server', () => ({
  getOAuthProviderAvailability: mockGetOAuthProviderAvailability,
}))

import { getBlocksMetadataServerTool } from '@/lib/copilot/tools/server/blocks/get-blocks-metadata'
import { GetBlocksMetadataResult } from '@/lib/copilot/tools/shared/schemas'

describe('getBlocksMetadataServerTool', () => {
  beforeEach(() => {
    mockGetOAuthProviderAvailability.mockReset()
    mockGetOAuthProviderAvailability.mockImplementation(async (providerIds: string[]) =>
      Object.fromEntries(providerIds.map((providerId) => [providerId, providerId === 'slack']))
    )
  })
  afterEach(() => vi.restoreAllMocks())

  it('serializes historical range modes and latest range choices', async () => {
    const result = await getBlocksMetadataServerTool.execute({ blockTypes: ['historical_data'] })
    const subBlocks = result.metadata.historical_data?.subBlocks

    expect(subBlocks?.find((subBlock) => subBlock.id === 'rangeMode')).toMatchObject({
      title: 'Range Mode',
      required: true,
      options: [
        { id: 'custom', label: 'Custom dates' },
        { id: 'latest', label: 'Latest range' },
      ],
    })
    const range = subBlocks?.find((subBlock) => subBlock.id === 'rangePresetId')
    expect(range).toMatchObject({
      title: 'Latest Range',
      required: true,
      description: 'Latest range available from the selected data provider and interval.',
    })
    expect(range?.options).not.toContainEqual(expect.objectContaining({ id: 'custom' }))
    expect(range?.options).toContainEqual({ id: '1m', label: 'Last 1 month' })
  })

  it('serializes Agent response format and model capability contracts', async () => {
    const result = await getBlocksMetadataServerTool.execute({ blockTypes: ['agent'] })
    const agent = GetBlocksMetadataResult.parse(JSON.parse(JSON.stringify(result))).metadata.agent

    expect(agent?.subBlocks?.find((field) => field.id === 'responseFormat')).toMatchObject({
      description: 'JSON object containing a JSON Schema in its schema field.',
    })
    expect(agent?.bestPractices).toContain(
      'Response Format must be a JSON object containing a JSON Schema in its schema field.'
    )
    for (const [id, capability] of [
      ['responseFormat', 'structuredOutput'],
      ['reasoningEffort', 'effort'],
    ]) {
      expect(agent?.subBlocks?.find((field) => field.id === id)?.condition).toEqual({
        field: 'model',
        operator: 'modelCapability',
        value: capability,
      })
    }
    const fieldIds = agent?.subBlocks?.map(({ id }) => id)
    for (const id of ['temperature', 'maxTokens', 'maxSteps', 'reasoningBudget'])
      expect(fieldIds).not.toContain(id)
  })

  it('keeps Agent, Router and Evaluator metadata within a bounded context', async () => {
    const input = { blockTypes: ['agent', 'router', 'evaluator'] }
    const result = await getBlocksMetadataServerTool.execute(input)
    expect(Object.keys(result.metadata)).toEqual(input.blockTypes)
    for (const block of Object.values(result.metadata)) {
      const model = block.subBlocks?.find((field) => field.id === 'model')
      expect(model?.description).toContain('modelQuery')
      expect(model?.options).toBeUndefined()
    }
    expect(result.modelSearch).toBeUndefined()
    expect(managedServices.listServices).not.toHaveBeenCalled()
    const encoded = getEncoding('o200k_base')
    const json = JSON.stringify(result)
    expect(Buffer.byteLength(json)).toBeLessThan(32_000)
    expect(encoded.encode(json).length).toBeLessThan(8_000)
  })

  it('returns one bounded native model search without duplicating options or exposing credentials', async () => {
    managedServices.credentials.openai = { defaultApiKey: 'managed-model-key' }
    const registry = vi.spyOn(modelRegistry, 'getModelRegistry').mockResolvedValue({
      providers: [
        {
          id: 'openrouter',
          name: 'OpenRouter',
          models: Array.from({ length: 21 }, (_, index) => ({
            id: `openrouter/fixture-${index}`,
            toolCall: true,
          })),
        },
      ],
      managedProviders: ['openrouter'],
    })
    const result = await getBlocksMetadataServerTool.execute({
      blockTypes: ['agent', 'router', 'evaluator'],
      modelQuery: 'openrouter/',
    })
    expect(result.modelSearch?.models).toHaveLength(20)
    expect(result.modelSearch?.total).toBe(21)
    for (const model of result.modelSearch!.models) {
      expect(model.id.toLowerCase()).toContain('openrouter/')
      expect(model).not.toHaveProperty('label')
      expect(typeof model.toolCall).toBe('boolean')
    }
    for (const block of Object.values(result.metadata))
      expect(block.subBlocks?.find((field) => field.id === 'model')?.options).toBeUndefined()
    expect(registry).toHaveBeenCalledOnce()
    expect(managedServices.readConfig).not.toHaveBeenCalled()
    expect(useModelRegistry.getState().providers).toEqual([])
    expect(JSON.stringify(result)).not.toMatch(/managed-model-key|apiKeyEnvVar/)
  })

  it.each([
    [' OPENROUTER/OPENAI/GPT-AUDIO ', 'openrouter/openai/gpt-audio'],
    ['openai/gpt-4.1', 'openai/gpt-4.1'],
    ['google/deep-research-preview-04-2026', 'google/deep-research-preview-04-2026'],
    ['google/deep-research-max-preview-04-2026', 'google/deep-research-max-preview-04-2026'],
    ['tinfoil/nomic-embed-text', 'tinfoil/nomic-embed-text'],
    ['openai/text-embedding-3-small', undefined],
    ['missing-provider/nonexistent-model', undefined],
  ])('searches the native language catalog for %s', async (modelQuery, firstId) => {
    managedServices.credentials.openrouter = { apiKey: 'managed-model-key' }
    const result = await getBlocksMetadataServerTool.execute({ blockTypes: ['router'], modelQuery })
    expect(result.modelSearch?.models[0]?.id).toBe(firstId)
    if (!firstId) expect(result.modelSearch).toEqual({ models: [], total: 0 })
    else expect(result.modelSearch?.models[0]).toMatchObject(modelRegistry.getNativeModel(firstId))
    expect(managedServices.listServices).toHaveBeenCalledOnce()
    expect(managedServices.readConfig).not.toHaveBeenCalled()
    expect(JSON.stringify(result)).not.toMatch(/managed-model-key|apiKeyEnvVar/)
  })

  it('excludes native entries published as image models', async () => {
    const result = await getBlocksMetadataServerTool.execute({
      blockTypes: ['agent'],
      modelQuery: 'openai/gpt-image-1',
    })
    expect(result.modelSearch?.models.some(({ id }) => id === 'openai/gpt-image-1')).toBe(false)
  })

  it('rejects blank model queries instead of expanding the whole catalog', async () => {
    await expect(
      getBlocksMetadataServerTool.execute({ blockTypes: ['agent'], modelQuery: ' ' })
    ).rejects.toThrow()
    expect(managedServices.listServices).not.toHaveBeenCalled()
  })

  it('returns Mermaid profiles and operation variants instead of schema-shaped metadata', async () => {
    const result = await getBlocksMetadataServerTool.execute({
      blockTypes: [
        'github',
        'condition',
        'input_trigger',
        'function',
        'reddit',
        'slack',
        'loop',
        'parallel',
      ],
    })

    expect(result.metadata.github).toEqual(
      expect.objectContaining({
        blockType: 'github',
        blockName: 'GitHub',
        mermaidContract: expect.objectContaining({
          renderKind: 'standard',
        }),
        mermaidExamples: expect.objectContaining({
          minimalDocument: expect.any(String),
          connectedDocument: expect.any(String),
        }),
        operations: expect.arrayContaining([
          expect.objectContaining({
            id: 'github_pr',
            mermaidExamples: expect.objectContaining({
              minimalDocument: expect.any(String),
            }),
          }),
        ]),
      })
    )
    expect(result.metadata.github).not.toHaveProperty('inputs')
    expect(result.metadata.github).not.toHaveProperty('outputs')
    expect(result.metadata.github).not.toHaveProperty('inputSchema')
    expect(result.metadata.reddit).toBeUndefined()
    expect(result.metadata.slack).toEqual(
      expect.objectContaining({
        blockType: 'slack',
        blockName: 'Slack',
      })
    )

    expect(result.metadata.condition?.mermaidContract.renderKind).toBe('condition')
    expect(result.metadata.input_trigger?.mermaidExamples.minimalDocument).toContain(
      '"inputFormat"'
    )
    expect(result.metadata.input_trigger?.mermaidExamples.minimalDocument).not.toContain(
      '"inputSchema"'
    )
    expect(
      result.metadata.input_trigger?.subBlocks?.find((subBlock) => subBlock.id === 'inputFormat')
        ?.description
    ).toContain('listingIdentity')
    expect(result.metadata.input_trigger?.inputReferenceGrammar).toEqual(
      expect.objectContaining({
        hardRequirement: true,
        workflowOutputs: expect.objectContaining({
          syntax: '<block.output>',
          summary: expect.stringMatching(/Copy the exact `path` returned[\s\S]*returned `type`/),
          sourceTools: expect.arrayContaining([
            'read_block_outputs',
            'read_block_upstream_references',
          ]),
        }),
        workflowVariables: expect.objectContaining({
          syntax: '<variable.name>',
          summary: expect.stringContaining('Copy the exact workflow variable tag'),
          sourceTools: ['read_workflow'],
        }),
        environmentVariables: expect.objectContaining({
          syntax: '{{ENV_VAR_NAME}}',
          sourceTools: ['read_environment_variables'],
        }),
      })
    )
    expect(result.metadata.loop?.mermaidContract.renderKind).toBe('loop_container')
    expect(result.metadata.loop?.bestPractices).toContain('Loop Start')
    expect(result.metadata.loop?.bestPractices).toContain('Loop End')
    expect(result.metadata.loop?.bestPractices).toContain('target the Loop block alias itself')
    expect(result.metadata.loop?.mermaidExamples.connectedDocument).toContain('n1 --> n2')
    expect(result.metadata.loop?.mermaidExamples.connectedDocument).not.toContain(
      'n1 --> n2__loop_start'
    )
    expect(result.metadata.loop?.mermaidExamples.connectedDocument).toContain('n3 --> n2__loop_end')
    expect(result.metadata.parallel?.bestPractices).toContain('Parallel Start')
    expect(result.metadata.parallel?.bestPractices).toContain('Parallel End')
    expect(result.metadata.parallel?.bestPractices).toContain(
      'target the Parallel block alias itself'
    )
    expect(result.metadata.function?.inputReferenceGrammar?.blockSpecificRules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          title: 'Use available indicators with full Historical Data output',
          examples: expect.arrayContaining([
            'await indicator.RSI(<historical_data>, { Length: 7 })',
            'await indicator["custom-indicator-id"](<historical_data>)',
          ]),
        }),
        expect.objectContaining({
          title: 'Do not author custom Pine indicators inside Function blocks',
        }),
      ])
    )
  })

  it('exposes every canonical container parameter through standard block metadata', async () => {
    const result = GetBlocksMetadataResult.parse(
      await getBlocksMetadataServerTool.execute({ blockTypes: ['loop', 'parallel'] })
    )
    const loop = result.metadata.loop
    const parallel = result.metadata.parallel

    expect(loop?.subBlocks?.map((field) => field.id)).toEqual([
      'loopType',
      'iterations',
      'forEachItems',
      'whileCondition',
    ])
    expect(loop?.subBlocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'loopType',
          defaultValue: 'for',
          options: [
            { id: 'for', label: 'For Loop' },
            { id: 'forEach', label: 'For Each' },
            { id: 'while', label: 'While' },
            { id: 'doWhile', label: 'Do While' },
          ],
        }),
        expect.objectContaining({
          id: 'iterations',
          inputType: 'number',
          supportsReferences: false,
          integer: true,
          min: 1,
          max: 100,
          defaultValue: 5,
          condition: { field: 'loopType', value: 'for' },
        }),
        expect.objectContaining({
          id: 'forEachItems',
          defaultValue: '',
          description: expect.stringContaining('array, object, JSON text'),
          condition: { field: 'loopType', value: 'forEach' },
        }),
        expect.objectContaining({
          id: 'whileCondition',
          defaultValue: '',
          condition: { field: 'loopType', value: ['while', 'doWhile'] },
        }),
      ])
    )
    expect(parallel?.subBlocks?.map((field) => field.id)).toEqual([
      'parallelType',
      'count',
      'distribution',
    ])
    expect(parallel?.subBlocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'parallelType',
          defaultValue: 'count',
          options: [
            { id: 'count', label: 'Parallel Count' },
            { id: 'collection', label: 'Parallel Each' },
          ],
        }),
        expect.objectContaining({
          id: 'count',
          inputType: 'number',
          supportsReferences: false,
          integer: true,
          min: 1,
          max: 20,
          defaultValue: 5,
          condition: { field: 'parallelType', value: 'count' },
        }),
        expect.objectContaining({
          id: 'distribution',
          defaultValue: '',
          description: expect.stringContaining('array, object, JSON text'),
          condition: { field: 'parallelType', value: 'collection' },
        }),
      ])
    )
    expect(loop?.inputReferenceGrammar?.hardRequirement).toBe(true)
    expect(parallel?.inputReferenceGrammar?.hardRequirement).toBe(true)
  })
})
