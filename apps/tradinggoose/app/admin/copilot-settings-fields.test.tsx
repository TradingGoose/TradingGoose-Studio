/** @vitest-environment jsdom */
import { act, useState } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import type { CopilotSettings } from '@/lib/copilot/settings'
import '@/lib/mastra/__test-utils__/managed-services'
import type { ReasoningOption } from '@/lib/mastra/reasoning'
import { getModelRegistry } from '@/lib/mastra/registry'
import { getModelOptions, retryFailedModelCatalog, useModelRegistry } from '@/stores/model-registry'
import { CopilotSettingsFields } from './copilot-settings-fields'

let root: Root
let container: HTMLDivElement
let queryClient: QueryClient
let settings: CopilotSettings
const environment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
const originalRegistry = useModelRegistry.getState()
const loadRegistry = vi.fn(async () => {})
const reasoningOptions: ReasoningOption[] = [
  { type: 'effort', values: ['low', 'high'], defaultValue: 'low' },
]
const scrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')

function Harness({ initial }: { initial: CopilotSettings }) {
  const [value, setValue] = useState(initial)
  settings = value
  return <CopilotSettingsFields value={value} onChange={setValue} />
}

async function render(initial: CopilotSettings) {
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <Harness initial={initial} />
        </TooltipProvider>
      </QueryClientProvider>
    )
  )
}

const searchInput = () => document.querySelector<HTMLInputElement>('input[aria-label="Model"]')!
const candidate = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button[data-option-index]')].find(
    (button) => button.textContent?.trim() === label
  )!
async function openPicker(index: number) {
  await act(async () =>
    container.querySelector<HTMLButtonElement>(`#copilot-model-${index}`)!.click()
  )
  expect(searchInput()).not.toBeNull()
}
async function search(value: string) {
  await act(async () => {
    const input = searchInput()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
async function key(key: string) {
  await act(async () =>
    searchInput().dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
    )
  )
}
async function choose(index: number, id: string, label: string) {
  await openPicker(index)
  await search(id)
  expect(candidate(label)).toBeDefined()
  await act(async () => candidate(label).click())
}
async function click(label: string) {
  const button = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (candidate) =>
      candidate.textContent?.trim() === label || candidate.getAttribute('aria-label') === label
  )!
  await act(async () => button.click())
}

beforeEach(() => {
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
  loadRegistry.mockClear()
  useModelRegistry.setState({
    providers: [
      {
        id: 'openai',
        name: 'OpenAI',
        models: [
          { id: 'openai/first', toolCall: true, reasoningOptions },
          { id: 'openai/second', toolCall: true, reasoningOptions },
          { id: 'openai/listed-model', toolCall: true, reasoningOptions },
          { id: 'openai/no-tools', toolCall: false },
          { id: 'openai/unknown-tools' },
          { id: 'openai/no-reasoning', toolCall: true, reasoningOptions: [] },
          { id: 'openai/unknown-reasoning', toolCall: true },
        ],
      },
      {
        id: 'anthropic',
        name: 'Anthropic',
        models: [
          { id: 'anthropic/first', toolCall: true, reasoningOptions },
          { id: 'anthropic/second', toolCall: true, reasoningOptions },
        ],
      },
      {
        id: 'deepseek',
        name: 'DeepSeek',
        models: [{ id: 'deepseek/deepseek-chat', toolCall: true, reasoningOptions }],
      },
    ],
    status: 'loaded',
    load: loadRegistry,
  })
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  queryClient.setQueryData(['provider-icons'], {})
  environment.IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  vi.useRealTimers()
  act(() => root.unmount())
  queryClient.clear()
  container.remove()
  environment.IS_REACT_ACT_ENVIRONMENT = false
  useModelRegistry.setState(originalRegistry)
  if (scrollIntoView) Object.defineProperty(Element.prototype, 'scrollIntoView', scrollIntoView)
  else Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
})

it('refuses an unlisted typed ID and still selects a listed model', async () => {
  await render({ models: [] })
  expect(container.textContent).toContain('No models configured')
  await click('Add model')
  expect(container.querySelector('[role="alert"]')).not.toBeNull()
  await openPicker(0)
  expect(searchInput()).toHaveAttribute('placeholder', 'Search models')
  await search('openai/brand-new-model-2027')
  expect(candidate('brand-new-model-2027')).toBeUndefined()
  await key('Enter')
  expect(settings).toEqual({ models: [{ provider: 'openai', model: '' }] })
  expect(container.querySelector('[role="alert"]')).not.toBeNull()
  expect(container.querySelector('#copilot-model-0')).toHaveAttribute('aria-expanded', 'true')
  await search('openai/listed-model')
  await act(async () => candidate('listed-model').click())
  expect(settings).toEqual({ models: [{ provider: 'openai', model: 'listed-model' }] })
  expect(container.querySelector('[role="alert"]')).toBeNull()
  expect(container.querySelector('#copilot-model-0')).toHaveAttribute('aria-expanded', 'false')
  expect(container.querySelector('#copilot-model-0')?.textContent).toBe('listed-model')
  expect(container.querySelector('#copilot-model-0')).toHaveAttribute(
    'title',
    'openai/listed-model'
  )
  expect(loadRegistry).not.toHaveBeenCalled()
})

it('requires affirmative tools and active reasoning only for the Agent and Copilot projection', () => {
  const toolModels = getModelOptions(true).map(({ id }) => id)
  const allModels = getModelOptions().map(({ id }) => id)
  expect(toolModels).toContain('openai/first')
  expect(toolModels).not.toContain('openai/no-tools')
  expect(toolModels).not.toContain('openai/unknown-tools')
  expect(toolModels).not.toContain('openai/no-reasoning')
  expect(toolModels).not.toContain('openai/unknown-reasoning')
  expect(allModels).toEqual(
    expect.arrayContaining([
      'openai/first',
      'openai/no-tools',
      'openai/unknown-tools',
      'openai/no-reasoning',
      'openai/unknown-reasoning',
    ])
  )
})

it('uses native provider sidebar choices and searches provider names with full model IDs', async () => {
  await render({ models: [{ provider: 'openai', model: 'first' }] })
  await openPicker(0)
  expect(container.querySelector('datalist')).toBeNull()
  expect(container.querySelector('#copilot-provider-0')).toBeNull()
  await click('DeepSeek')
  expect(candidate('deepseek-chat')).toBeDefined()
  await search('Anthropic')
  expect(candidate('first')).toBeDefined()
  expect(document.querySelector('button[aria-label="OpenAI"]')).toBeNull()
  await act(async () => candidate('first').click())
  expect(settings).toEqual({
    models: [{ provider: 'anthropic', model: 'first' }],
  })
})

it('omits missing tools or active reasoning without reinserting manual choices', async () => {
  await render({ models: [{ provider: 'openai', model: 'first' }] })
  await openPicker(0)
  expect(candidate('no-tools')).toBeUndefined()
  expect(candidate('first')).toBeDefined()
  for (const id of ['no-tools', 'unknown-tools', 'no-reasoning', 'unknown-reasoning']) {
    await search(`openai/${id}`)
    expect(candidate(id)).toBeUndefined()
    await key('Enter')
    expect(settings.models).toEqual([{ provider: 'openai', model: 'first' }])
  }
})

it('preserves namespaced provider and model IDs using the longest known provider prefix', async () => {
  useModelRegistry.setState({
    providers: [
      {
        id: 'private',
        name: 'Private',
        models: [{ id: 'private/other', toolCall: true, reasoningOptions }],
      },
      {
        id: 'private/inference',
        name: 'Private inference',
        models: [
          {
            id: 'private/inference/accounts/team/models/exact-model',
            toolCall: true,
            reasoningOptions,
          },
        ],
      },
    ],
  })
  await render({ models: [] })
  await click('Add model')
  await choose(
    0,
    'private/inference/accounts/team/models/exact-model',
    'accounts/team/models/exact-model'
  )
  expect(settings.models[0]).toEqual({
    provider: 'private/inference',
    model: 'accounts/team/models/exact-model',
  })
  await openPicker(0)
  await search('private/inference/accounts/team/models/new-model')
  expect(candidate('accounts/team/models/new-model')).toBeUndefined()
  await key('Enter')
  expect(settings).toEqual({
    models: [{ provider: 'private/inference', model: 'accounts/team/models/exact-model' }],
  })
})

it('prioritizes the qualified provider and identifies the serving provider for routed matches', async () => {
  useModelRegistry.setState(await getModelRegistry())
  await render({ models: [{ provider: 'openrouter', model: 'openai/gpt-6-astra-pro' }] })
  await openPicker(0)
  await search('openai/gpt-6-astra')
  const firstGroup = document.querySelector('[role="dialog"] button[aria-label]')
  expect(firstGroup).toHaveAttribute('aria-label', 'OpenAI')
  expect(firstGroup).toHaveAttribute('data-active', 'true')
  expect(candidate('gpt-6-astra')).toBeDefined()
  await click('OpenRouter')
  expect(candidate('openrouter/openai/gpt-6-astra')).toBeDefined()
  await search('OPENAI/GPT-6-ASTRA')
  await key('Enter')
  expect(settings.models).toEqual([{ provider: 'openai', model: 'gpt-6-astra' }])

  await openPicker(0)
  await search('openai/gpt-oss-120b')
  expect(document.querySelector('button[aria-label="OpenAI"]')).toBeNull()
  await click('Together AI')
  await act(async () => candidate('togetherai/openai/gpt-oss-120b').click())
  expect(settings.models).toEqual([{ provider: 'togetherai', model: 'openai/gpt-oss-120b' }])
})

it('commits the exact listed ID when a longer model appears first in the same provider', async () => {
  useModelRegistry.setState({
    providers: [
      {
        id: 'openai',
        name: 'OpenAI',
        models: [
          { id: 'openai/future-model-preview', toolCall: true, reasoningOptions },
          { id: 'openai/future-model', toolCall: true, reasoningOptions },
        ],
      },
    ],
  })
  await render({
    models: [{ provider: 'openai', model: 'future-model-preview' }],
  })
  await openPicker(0)
  await search('openai/future-model')
  expect(document.querySelector('[data-option-index="0"]')?.textContent).toBe('future-model')
  await key('Enter')
  expect(settings).toEqual({
    models: [{ provider: 'openai', model: 'future-model' }],
  })
})

it.each(['idle', 'failed', 'loaded'] as const)(
  'only retries a failed catalog on settings mount (status %s)',
  async (status) => {
    useModelRegistry.setState({ providers: [], status })
    await render({ models: [] })
    expect(loadRegistry).toHaveBeenCalledTimes(status === 'failed' ? 1 : 0)
    expect(container.querySelector('button')!.disabled).toBe(status !== 'failed')
    expect(container.querySelector('[role="alert"], [role="status"]')).toBeNull()
    expect(container).not.toHaveTextContent('Try again')
    expect(settings.models).toEqual([])
  }
)

it('keeps the last catalog on HTTP and payload errors and accepts a valid empty catalog', async () => {
  vi.useFakeTimers()
  const { providers } = useModelRegistry.getState()
  const requests = vi.mocked(fetch).mockClear()
  useModelRegistry.setState({ load: originalRegistry.load })
  requests.mockResolvedValueOnce(Response.json({ providers, managedProviders: ['openai'] }))
  await originalRegistry.load()
  for (const response of [
    new Response(null, { status: 503 }),
    new Response(''),
    Response.json({}),
  ]) {
    const before = requests.mock.calls.length
    requests.mockResolvedValueOnce(response.clone()).mockResolvedValueOnce(response)
    const loading = originalRegistry.load('openai')
    await vi.advanceTimersByTimeAsync(1000)
    await loading
    expect(requests).toHaveBeenCalledTimes(before + 2)
    expect(useModelRegistry.getState()).toMatchObject({
      providers,
      managedProviders: ['openai'],
      status: 'failed',
    })
  }
  requests.mockResolvedValueOnce(Response.json({ providers, managedProviders: [] }))
  retryFailedModelCatalog()
  await vi.waitFor(() =>
    expect(useModelRegistry.getState()).toMatchObject({
      providers,
      managedProviders: [],
      status: 'loaded',
    })
  )
  requests.mockResolvedValueOnce(Response.json({ providers: [], managedProviders: [] }))
  await originalRegistry.load()
  expect(useModelRegistry.getState()).toMatchObject({ providers: [], managedProviders: [] })
})

it('makes an already mounted picker usable after one shared automatic retry', async () => {
  const { providers } = useModelRegistry.getState()
  useModelRegistry.setState({ providers: [], status: 'idle' })
  await render({ models: [] })
  expect(container.querySelector('button')).toBeDisabled()
  const requests = vi.mocked(fetch).mockClear()
  requests.mockRejectedValueOnce(new TypeError('Network error'))
  requests.mockResolvedValueOnce(Response.json({ providers, managedProviders: [] }))
  vi.useFakeTimers()
  await act(async () => {
    const loading = Promise.all([originalRegistry.load(), originalRegistry.load()])
    await vi.advanceTimersByTimeAsync(1000)
    await loading
  })
  vi.useRealTimers()
  expect(requests).toHaveBeenCalledTimes(2)
  await click('Add model')
  await choose(0, 'openai/listed-model', 'listed-model')
  expect(settings.models).toEqual([{ provider: 'openai', model: 'listed-model' }])
})

it.each(['Add model', 'saved picker'])('recovers from the same screen using %s', async (action) => {
  const { providers } = useModelRegistry.getState()
  useModelRegistry.setState({ providers: [], status: 'idle', load: originalRegistry.load })
  const initial = { models: action === 'Add model' ? [] : [{ provider: 'openai', model: 'first' }] }
  await render(initial)
  const requests = vi.mocked(fetch).mockClear()
  requests.mockResolvedValueOnce(new Response(null, { status: 503 }))
  requests.mockResolvedValueOnce(new Response(null, { status: 503 }))
  vi.useFakeTimers()
  await act(async () => {
    const loading = originalRegistry.load()
    await vi.advanceTimersByTimeAsync(1000)
    await loading
  })
  vi.useRealTimers()
  expect(requests).toHaveBeenCalledTimes(2)
  expect(settings).toEqual(initial)

  requests.mockResolvedValueOnce(Response.json({ providers, managedProviders: [] }))
  if (action === 'Add model') {
    await click(action)
    expect(requests).toHaveBeenCalledTimes(3)
  }
  await choose(0, 'openai/listed-model', 'listed-model')
  expect(requests).toHaveBeenCalledTimes(3)
  expect(settings.models).toEqual([{ provider: 'openai', model: 'listed-model' }])
})

it('refreshes on a credential save after bootstrap fails, including when the catalog is empty', async () => {
  vi.useFakeTimers()
  useModelRegistry.setState({ providers: [], status: 'idle' })
  const requests = vi.mocked(fetch).mockClear()
  requests.mockResolvedValueOnce(new Response(null, { status: 500 }))
  requests.mockResolvedValueOnce(new Response(null, { status: 500 }))
  const loading = originalRegistry.load()
  await vi.advanceTimersByTimeAsync(1000)
  await loading
  expect(requests).toHaveBeenCalledTimes(2)
  expect(useModelRegistry.getState().status).toBe('failed')

  requests.mockResolvedValueOnce(Response.json({ providers: [], managedProviders: [] }))
  await originalRegistry.load('openai')
  expect(useModelRegistry.getState().status).toBe('loaded')
  await originalRegistry.load('openai')
  expect(requests).toHaveBeenCalledTimes(3)
})

it('shares a pending fetch and refreshes only a catalog provider after its credential changes', async () => {
  const { providers } = useModelRegistry.getState()
  useModelRegistry.setState({ providers: [], managedProviders: [] })
  let finishBootstrap!: (response: Response) => void
  const requests = vi.mocked(fetch).mockClear()
  requests.mockReturnValueOnce(
    new Promise((resolve) => {
      finishBootstrap = resolve
    })
  )
  requests.mockResolvedValueOnce(Response.json({ providers, managedProviders: ['openai'] }))

  const bootstrap = originalRegistry.load()
  const concurrent = originalRegistry.load()
  const unrelated = originalRegistry.load('resend')
  const changed = originalRegistry.load('openai')
  expect(requests).toHaveBeenCalledTimes(1)
  finishBootstrap(Response.json({ providers, managedProviders: [] }))
  await Promise.all([bootstrap, concurrent, unrelated, changed])
  expect(requests).toHaveBeenCalledTimes(2)
  expect(useModelRegistry.getState().managedProviders).toEqual(['openai'])

  await originalRegistry.load('resend')
  expect(requests).toHaveBeenCalledTimes(2)
})

it('keeps an unlisted saved choice visible and leaves settings unchanged on registry failure', async () => {
  const original = {
    models: [{ provider: 'openai', model: 'future-model' }],
  }
  await render(original)
  await openPicker(0)
  expect(candidate('future-model')).toBeUndefined()
  expect(container.querySelector('#copilot-model-0')?.textContent).toBe('future-model')
  await search('openai/future-model')
  const popup = document.querySelector('[role="dialog"]')!
  expect(popup).toHaveTextContent('No matching options found.')
  await act(async () => useModelRegistry.setState({ providers: [], status: 'failed' }))
  expect(popup).toHaveTextContent('Could not load the model catalog.')
  await key('Enter')
  await key('Escape')
  expect(container.querySelector('#copilot-model-0')?.textContent).toBe('future-model')
  expect(container.querySelector('#copilot-model-0')).toHaveAttribute(
    'title',
    'openai/future-model'
  )
  expect(settings).toEqual(original)
})

it('edits rows independently while preserving their order', async () => {
  await render({
    models: [
      { provider: 'openai', model: 'first' },
      { provider: 'anthropic', model: 'second' },
    ],
  })
  await choose(0, 'openai/listed-model', 'listed-model')
  expect(settings.models[1]).toEqual({ provider: 'anthropic', model: 'second' })
  await choose(1, 'deepseek/deepseek-chat', 'deepseek-chat')
  expect(settings).toEqual({
    models: [
      { provider: 'openai', model: 'listed-model' },
      { provider: 'deepseek', model: 'deepseek-chat' },
    ],
  })
})

it('preserves the remaining order when removing rows and allows an empty list', async () => {
  await render({
    models: [
      { provider: 'openai', model: 'first' },
      { provider: 'deepseek', model: 'deepseek-chat' },
    ],
  })
  await click('Remove model row 1')
  expect(settings).toEqual({ models: [{ provider: 'deepseek', model: 'deepseek-chat' }] })
  await click('Remove model row 1')
  expect(settings).toEqual({ models: [] })
})

it('validates duplicate exact pairs while allowing the same model name under different providers', async () => {
  await render({
    models: [
      { provider: 'openai', model: 'first' },
      { provider: 'anthropic', model: 'first' },
    ],
  })
  expect(container.querySelector('[role="alert"]')).toBeNull()
  await choose(1, 'openai/first', 'first')
  expect(container.querySelector('[role="alert"]')).toHaveTextContent('duplicate provider/model')
  expect(settings.models[1]).toEqual({ provider: 'openai', model: 'first' })
})

it('trims pasted outer whitespace when selecting an exact listed model', async () => {
  await render({ models: [{ provider: 'openai', model: 'first' }] })
  await openPicker(0)
  await search(' openai/listed-model ')
  await key('Enter')
  expect(settings).toEqual({
    models: [{ provider: 'openai', model: 'listed-model' }],
  })
})

it('navigates native options with arrows and commits only the edited row on Enter', async () => {
  await render({
    models: [
      { provider: 'openai', model: 'first' },
      { provider: 'anthropic', model: 'second' },
    ],
  })
  await openPicker(0)
  await key('ArrowDown')
  await key('ArrowDown')
  expect(settings.models[0]).toEqual({ provider: 'openai', model: 'first' })
  await key('Enter')
  expect(settings.models[0]).toEqual({ provider: 'openai', model: 'second' })
  expect(settings.models[1]).toEqual({ provider: 'anthropic', model: 'second' })
})

it('cancels search and preserves text-editing keys without changing saved choices', async () => {
  const original = {
    models: [
      { provider: 'openai', model: 'first' },
      { provider: 'anthropic', model: 'second' },
    ],
  }
  await render(original)
  await openPicker(0)
  await search('openai/uncommitted-model')
  for (const value of ['ArrowLeft', 'ArrowRight', 'Home', 'End']) await key(value)
  expect(settings).toEqual(original)
  await key('Escape')
  expect(container.querySelector('#copilot-model-0')).toHaveAttribute('aria-expanded', 'false')
  expect(settings).toEqual(original)
})
