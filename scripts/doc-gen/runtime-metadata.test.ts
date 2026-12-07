import { execFileSync } from 'child_process'
import path from 'path'
import { beforeAll, describe, expect, it } from 'bun:test'

const rootDir = path.resolve(import.meta.dir, '../..')

interface MetadataSnapshot {
  surveyTypes: Array<{ name: string; type: string }>
  surveyPage: string
  toolTypes: string[]
  builtInTypes: string[]
  tradingSubBlocks: string[]
  tradingParams: string[]
  formsParams: string[]
  airtableList?: string
  vaultCreateMatters?: string
  vaultParamsWithoutDescriptions: string[]
  datadogSeriesPlaceholder?: string
  visionModelOptions: Array<{ id: string; label: string }>
  visionModelDefault?: string
  translateModelOptions: Array<{ id: string; label: string }>
  translateModelHasOptions: boolean
  translateModelHasDefault: boolean
  translateApiKeyRequired?: boolean
  invalidOperationMappings: string[]
  undocumentedTools: string[]
  translateToolIds: string[]
  translateParams: string[]
  translateOutputs: string[]
  historyOutputs: string[]
  detailOutputs: string[]
  triggerIds: string[]
  scheduleDelivery?: string
  scheduleTypeDefault?: string
  scheduleTimezoneDefault?: string
  portfolioDelivery?: string
  portfolioInstructions: string[]
  portfolioOutputKeys: string[]
  portfolioPropertyKeys: string[]
  portfolioMonitorOutputs: string[]
  portfolioPageMatchesSource: boolean
  portfolioSchema: Array<{
    name: string
    type: string
    children?: Array<{ name: string; type: string }>
  }>
}

let metadata: MetadataSnapshot

beforeAll(() => {
  const script = `
    globalThis.fetch = () => { throw new Error('Documentation metadata attempted a network request') }
    const {
      getBlockDocConfigs,
      getToolDocConfigs,
      getTriggerDocConfigs,
      loadToolDocSources,
    } = await import('./scripts/doc-gen/runtime-metadata')
    const { renderTriggerPage } = await import('./scripts/doc-gen/render-trigger-page')
    const { renderToolPage } = await import('./scripts/doc-gen/render-tool-page')
    const { readFileSync } = await import('node:fs')
    const sources = await loadToolDocSources(process.cwd())
    const byType = new Map(sources.map((source) => [source.config.type, source]))
    const triggers = getTriggerDocConfigs()
    const byTriggerId = new Map(triggers.map((trigger) => [trigger.id, trigger]))
    const invalidOperationMappings = []
    const undocumentedTools = []
    for (const source of sources) {
      const page = renderToolPage(source.config, source.toolInfo, undefined, source.blockInfo)
      for (const toolId of source.toolInfo.keys()) {
        if (!page.includes(toolId)) undocumentedTools.push(source.config.type + ': ' + toolId)
      }
      const operationField = source.config.subBlocks.find(
        (subBlock) => subBlock.id === source.config.operationFieldId
      )
      if (
        operationField &&
        Object.keys(source.config.operationToolMap ?? {}).length !== operationField.options.length
      ) {
        invalidOperationMappings.push(source.config.type + ': incomplete operation map')
      }
      for (const toolId of Object.values(source.config.operationToolMap ?? {})) {
        if (!source.config.tools?.access?.includes(toolId) || !source.toolInfo.has(toolId)) {
          invalidOperationMappings.push(source.config.type + ': ' + toolId)
        }
      }
    }
    const trading = byType.get('trading_action')
    const forms = byType.get('google_forms')
    const vault = byType.get('google_vault')
    const datadog = byType.get('datadog')
    const vision = byType.get('vision')
    const translate = byType.get('translate')
    const history = byType.get('trading_order_history')
    const detail = byType.get('trading_order_detail')
    const portfolio = byTriggerId.get('portfolio_state_trigger')
    const portfolioPage = renderTriggerPage('portfolio', [portfolio])
    console.log(JSON.stringify({
      surveyTypes: byType.get('posthog').toolInfo.get('posthog_update_survey').params,
      surveyPage: renderToolPage(byType.get('posthog').config, byType.get('posthog').toolInfo),
      toolTypes: getToolDocConfigs().map((config) => config.type),
      builtInTypes: getBlockDocConfigs().map((config) => config.type),
      tradingSubBlocks: trading.config.subBlocks.map((field) => field.id),
      tradingParams: trading.toolInfo.get('trading_place_order').params.map((param) => param.name),
      formsParams: forms.toolInfo.get('google_forms_get_responses').params.map((param) => param.name),
      airtableList: byType.get('airtable').config.operationToolMap?.list,
      vaultCreateMatters: vault.config.operationToolMap?.create_matters,
      vaultParamsWithoutDescriptions: [...vault.toolInfo].flatMap(([toolId, info]) =>
        info.params
          .filter((param) => param.description === 'No description')
          .map((param) => toolId + ': ' + param.name)
      ),
      datadogSeriesPlaceholder: datadog.config.subBlocks.find(
        (field) => field.id === 'series'
      )?.placeholder,
      visionModelOptions: vision.config.subBlocks.find((field) => field.id === 'model')?.options ?? [],
      visionModelDefault: vision.config.subBlocks.find((field) => field.id === 'model')
        ?.defaultValue,
      translateModelOptions:
        translate.config.subBlocks.find((field) => field.id === 'model')?.options ?? [],
      translateModelHasOptions: Object.hasOwn(
        translate.config.subBlocks.find((field) => field.id === 'model'),
        'options'
      ),
      translateModelHasDefault: Object.hasOwn(
        translate.config.subBlocks.find((field) => field.id === 'model'),
        'defaultValue'
      ),
      translateApiKeyRequired: translate.toolInfo.get('llm_chat').params.find(
        (param) => param.name === 'apiKey'
      )?.required,
      invalidOperationMappings,
      undocumentedTools,
      translateToolIds: [...translate.toolInfo.keys()],
      translateParams: translate.toolInfo.get('llm_chat').params.map((param) => param.name),
      translateOutputs: Object.keys(translate.toolInfo.get('llm_chat').outputs),
      historyOutputs: Object.keys(history.toolInfo.get('trading_order_history').outputs),
      detailOutputs: Object.keys(detail.toolInfo.get('trading_order_detail').outputs),
      triggerIds: triggers.map((trigger) => trigger.id),
      scheduleDelivery: byTriggerId.get('schedule')?.delivery,
      scheduleTypeDefault: byTriggerId.get('schedule')?.subBlocks.find(
        (field) => field.id === 'scheduleType'
      )?.defaultValue,
      scheduleTimezoneDefault: byTriggerId.get('schedule')?.subBlocks.find(
        (field) => field.id === 'timezone'
      )?.defaultValue,
      portfolioDelivery: portfolio?.delivery,
      portfolioInstructions: portfolio?.instructions ?? [],
      portfolioOutputKeys: Object.keys(portfolio.outputs.portfolio),
      portfolioPropertyKeys: Object.keys(portfolio.outputs.portfolio.properties),
      portfolioMonitorOutputs: Object.keys(portfolio.outputs.monitor.properties),
      portfolioPageMatchesSource: portfolioPage === readFileSync(
        './apps/docs/content/docs/en/triggers/portfolio.mdx', 'utf8'
      ),
      portfolioSchema: JSON.parse(portfolioPage.match(/fields=\\{(\\[[\\s\\S]*?\\])\\}/)[1]),
    }))
  `
  metadata = JSON.parse(
    execFileSync(process.execPath, ['-e', script], { cwd: rootDir, encoding: 'utf8' })
  )
})

describe('runtime documentation metadata', () => {
  it('keeps built-in blocks out of integration tool generation', () => {
    expect(metadata.builtInTypes).toHaveLength(18)
    expect(metadata.builtInTypes).toContain('evaluator')
    expect(metadata.builtInTypes).toContain('loop')
    expect(metadata.builtInTypes).toContain('parallel')
    for (const type of metadata.builtInTypes) expect(metadata.toolTypes).not.toContain(type)
    expect(metadata.toolTypes).not.toContain('evaluator')
    expect(metadata.toolTypes).not.toContain('number')
  })

  it('loads canonical provider configs and resolves every static operation mapping', () => {
    expect(metadata.tradingSubBlocks).toContain('listing')
    expect(metadata.tradingParams).toContain('listing')
    expect(metadata.formsParams).toEqual(['formId', 'responseId', 'pageSize'])
    expect(metadata.airtableList).toBe('airtable_list_records')
    expect(metadata.vaultCreateMatters).toBe('google_vault_create_matters')
    expect(metadata.vaultParamsWithoutDescriptions).toEqual([])
    expect(metadata.invalidOperationMappings).toEqual([])
    expect(metadata.undocumentedTools).toEqual([])
  })

  it('normalizes dynamic preview values without changing the runtime block', () => {
    expect(metadata.datadogSeriesPlaceholder).toContain('"timestamp": 1700000000')
  })

  it('resolves safe runtime choices and defaults without inventing dynamic choices', () => {
    expect(metadata.visionModelOptions).toEqual([])
    expect(metadata.visionModelDefault).toBeUndefined()
    expect(metadata.translateModelOptions).toEqual([])
    expect(metadata.translateModelHasOptions).toBe(false)
    expect(metadata.translateModelHasDefault).toBe(false)
    expect(metadata.translateApiKeyRequired).not.toBe(true)
  })

  it('documents the single native chat tool from its runtime contract', () => {
    expect(metadata.translateToolIds).toEqual(['llm_chat'])
    expect(metadata.translateParams).toContain('model')
    expect(metadata.translateParams).toContain('systemPrompt')
    expect(metadata.translateOutputs).toEqual(['content', 'model', 'tokens', 'cost'])
  })

  it('uses complete runtime schemas for regression-sensitive trading tools', () => {
    expect(metadata.historyOutputs).toEqual([
      'history',
      'count',
      'workspaceId',
      'startDate',
      'endDate',
    ])
    expect(metadata.detailOutputs).toEqual([
      'summary',
      'provider',
      'appOrderId',
      'providerOrderId',
      'workspaceId',
      'logId',
      'orderDetail',
    ])
  })

  it('loads only non-core triggers and distinguishes schedule from polling', () => {
    expect(metadata.triggerIds).not.toContain('api')
    expect(metadata.triggerIds).not.toContain('chat')
    expect(metadata.triggerIds).not.toContain('manual')
    expect(metadata.scheduleDelivery).toBe('schedule')
    expect(metadata.scheduleTypeDefault).toBe('daily')
    expect(metadata.scheduleTimezoneDefault).toBe('UTC')
    expect(metadata.portfolioDelivery).toBe('polling')
    expect(metadata.portfolioInstructions).toHaveLength(4)
  })

  it('renders canonical portfolio object properties from the runtime contract', () => {
    expect(metadata.portfolioOutputKeys).toEqual(['type', 'description', 'properties'])
    expect(metadata.portfolioPropertyKeys).toEqual(['identity', 'detail'])
    expect(metadata.portfolioMonitorOutputs).toEqual([
      'id',
      'workflowId',
      'blockId',
      'providerId',
      'serviceId',
      'accountId',
    ])
    expect(metadata.portfolioSchema.find((field) => field.name === 'portfolio')).toMatchObject({
      name: 'portfolio',
      type: 'object',
      children: [
        { name: 'identity', type: 'object' },
        { name: 'detail', type: 'object' },
      ],
    })
    expect(metadata.portfolioSchema.find((field) => field.name === 'monitor')).toMatchObject({
      name: 'monitor',
      type: 'object',
      children: metadata.portfolioMonitorOutputs.map((name) => ({ name, type: 'string' })),
    })
    expect(metadata.portfolioPageMatchesSource).toBe(true)
  })
})

it('renders nullable survey types within one documentation table cell', () => {
  for (const name of ['startDate', 'endDate', 'linkedFlagId', 'responsesLimit']) {
    const type = name === 'responsesLimit' ? 'number or null' : 'string or null'
    expect(metadata.surveyTypes.find((param) => param.name === name)?.type).toBe(type)
    expect(metadata.surveyPage).toContain(type)
  }
  expect(metadata.surveyPage).not.toContain('string,null')
})
