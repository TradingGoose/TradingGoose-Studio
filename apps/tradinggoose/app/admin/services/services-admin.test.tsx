/** @vitest-environment jsdom */
import { act, type ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { adminServicesKeys } from '@/hooks/queries/admin-services'
import { useModelRegistry } from '@/stores/model-registry'
import { AdminServices } from './services-admin'

vi.mock('@/app/admin/page-shell', () => ({
  AdminPageShell: ({ children }: { children: ReactNode }) => children,
}))
vi.mock('@/app/workspace/[workspaceId]/knowledge/components', () => ({ SearchInput: () => null }))

it('refreshes provider availability on clearing a key, while settings and key rotation only save', async () => {
  const key = {
    key: 'apiKey',
    label: 'API Key',
    description: '',
    value: '',
    hasValue: true,
    required: true,
  }
  const service = {
    id: 'openai',
    displayName: 'OpenAI',
    description: '',
    credentials: [key],
    settings: [
      {
        ...key,
        key: 'enabled',
        label: 'Enabled',
        type: 'boolean',
        value: 'true',
        defaultValue: '',
      },
    ],
  }
  const snapshot = { services: [service] }
  const queryClient = new QueryClient()
  queryClient.setQueryData(adminServicesKeys.snapshot(), snapshot)
  const requests = vi.mocked(fetch).mockClear()
  const load = vi.spyOn(useModelRegistry.getState(), 'load').mockResolvedValue()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const button = (label: string) =>
    [...container.querySelectorAll('button')].find((item) => item.textContent?.includes(label))!
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <AdminServices />
        </QueryClientProvider>
      )
    )
    await act(async () => button('OpenAI').click())
    requests.mockResolvedValueOnce(Response.json(snapshot))
    await act(async () => button('Clear Enabled').click())
    await act(async () => button('Edit API Key').click())
    const input = container.querySelector<HTMLInputElement>(
      '#system-service-credential-openai-apiKey'
    )!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        input,
        'replacement'
      )
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    requests.mockResolvedValueOnce(Response.json(snapshot))
    await act(async () => button('Save API Key').click())
    expect(requests).toHaveBeenCalledTimes(2)
    expect(load).not.toHaveBeenCalled()

    requests.mockResolvedValueOnce(
      Response.json({ services: [{ ...service, credentials: [{ ...key, hasValue: false }] }] })
    )
    await act(async () => button('Clear API Key').click())
    expect(requests).toHaveBeenCalledTimes(3)
    expect(load.mock.calls).toEqual([['openai']])
  } finally {
    act(() => root.unmount())
    container.remove()
    queryClient.clear()
    load.mockRestore()
    vi.unstubAllGlobals()
  }
})
