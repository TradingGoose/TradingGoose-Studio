import { createWithEqualityFn as create } from 'zustand/traditional'
import { createLogger } from '@/lib/logs/console/logger'
import type { RegistryModel, RegistryProvider } from '@/lib/mastra/registry'
import { getProviderIcon } from '@/lib/ui/provider-icon'
import type { SubBlockConfig } from '@/blocks/types'

const logger = createLogger('ModelRegistry')
let pendingLoad: Promise<void> | undefined

interface ModelRegistryState {
  providers: RegistryProvider[]
  managedProviders: string[]
  status: 'idle' | 'loaded' | 'failed'
  load: (changedServiceId?: string) => Promise<void>
}

export const modelCatalogEmptyLabels = {
  idle: 'loading',
  failed: 'modelCatalogLoadFailed',
  loaded: 'noMatchingOptionsFound',
} as const

async function fetchCatalog(): Promise<Pick<ModelRegistryState, 'providers' | 'managedProviders'>> {
  const response = await fetch('/api/models')
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const data = await response.json()
  if (!Array.isArray(data?.providers) || !Array.isArray(data.managedProviders)) {
    throw new Error(`Invalid model registry response (HTTP ${response.status}).`)
  }
  return { providers: data.providers, managedProviders: data.managedProviders }
}

export const useModelRegistry = create<ModelRegistryState>((set, get) => ({
  providers: [],
  managedProviders: [],
  status: 'idle',
  load: async (changedServiceId) => {
    if (changedServiceId) {
      await pendingLoad
      const { status, providers } = get()
      if (status === 'loaded' && !providers.some(({ id }) => id === changedServiceId)) return
    }
    pendingLoad ??= fetchCatalog()
      .catch(async () => {
        await new Promise((resolve) => setTimeout(resolve, 1000))
        return fetchCatalog()
      })
      .then(
        (catalog) => {
          pendingLoad = undefined
          set({ ...catalog, status: 'loaded' })
        },
        (error) => {
          pendingLoad = undefined
          set({ status: 'failed' })
          logger.warn('Failed to load model registry', { error })
        }
      )
    return pendingLoad
  },
}))

export function retryFailedModelCatalog() {
  const { status, load } = useModelRegistry.getState()
  if (status === 'failed') void load()
}

export function getRegistryModel(model: string): RegistryModel | undefined {
  for (const provider of useModelRegistry.getState().providers) {
    const found = provider.models.find(({ id }) => id === model)
    if (found) return found
  }
  return undefined
}

export function getModelProvider(model: string): string | undefined {
  return useModelRegistry
    .getState()
    .providers.find((provider) => provider.models.some(({ id }) => id === model))?.id
}

export function getModelOptions(forAgent = false) {
  return useModelRegistry.getState().providers.flatMap((provider) => {
    const icon = getProviderIcon(provider.id)
    return provider.models
      .filter(
        ({ toolCall, reasoningOptions }) =>
          !forAgent || (toolCall === true && Boolean(reasoningOptions?.[0]?.values.length))
      )
      .map(({ id }) => ({
        id,
        label: id.slice(provider.id.length + 1),
        group: provider.id,
        searchLabel: `${id} ${provider.name}`,
        icon,
      }))
  })
}

export function getModelGroups() {
  return useModelRegistry
    .getState()
    .providers.map(({ id, name }) => ({ id, label: name, icon: getProviderIcon(id) }))
}

export function rankModelSearchResults<
  Item extends { id: string; label: string },
  Group extends { id: string },
>(query: string, items: Item[], groups: Group[]) {
  if (!query.includes('/')) return { items, groups }
  const exact: Item[] = []
  const prefixes: Item[] = []
  const others: Item[] = []
  for (const item of items) {
    const id = item.id.toLowerCase()
    if (id === query) exact.push(item)
    else if (id.startsWith(query)) prefixes.push(item)
    else others.push({ ...item, label: item.id })
  }
  // Registered provider IDs can themselves contain slashes.
  const providerPrefixLength = ({ id }: Group) =>
    query.startsWith(`${id.toLowerCase()}/`) ? id.length : 0
  return {
    items: [...exact, ...prefixes, ...others],
    groups: [...groups].sort((a, b) => providerPrefixLength(b) - providerPrefixLength(a)),
  }
}

export const modelField: SubBlockConfig = {
  id: 'model',
  title: 'Model',
  type: 'combobox',
  layout: 'half',
  placeholder: 'Type or select a model...',
  required: true,
  dropdownMode: 'sidebar',
  autoSelectFirstOption: false,
  optionGroups: getModelGroups,
  options: () => getModelOptions(),
}

export const modelApiKeyField: SubBlockConfig = {
  id: 'apiKey',
  title: 'API Key',
  type: 'short-input',
  layout: 'full',
  placeholder: 'Enter your API key',
  password: true,
  connectionDroppable: false,
  required: () => {
    const { providers, managedProviders } = useModelRegistry.getState()
    return {
      field: 'model',
      value: providers
        .filter(({ id }) => managedProviders.includes(id))
        .flatMap(({ models }) => models.map(({ id }) => id)),
      not: true,
    }
  },
  description:
    'Required unless Studio has a configured connection for this provider. Using the Studio connection counts toward account usage.',
}
