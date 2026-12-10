/** @vitest-environment jsdom */
import { act } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { useAdminWorkspaces } from './workspace'

it('A6 workspace administration uses current permission, without retained team-owner fallback', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const rows = [
    {
      id: 'retained',
      name: 'Retained',
      ownerId: 'A',
      billingOwner: { type: 'organization', organizationId: 'team' },
    },
    {
      id: 'derived',
      name: 'Team admin',
      ownerId: 'B',
      billingOwner: { type: 'organization', organizationId: 'team' },
    },
    { id: 'personal', name: 'Personal', ownerId: 'A', billingOwner: { type: 'user', userId: 'A' } },
  ]
  vi.stubGlobal('fetch', async (url: string) =>
    Response.json(
      url === '/api/workspaces'
        ? { workspaces: rows }
        : { currentUserPermission: url.includes('/retained/') ? 'read' : 'admin' }
    )
  )
  const client = new QueryClient()
  const node = document.createElement('div')
  const root = createRoot(node)
  function View() {
    return <output>{JSON.stringify(useAdminWorkspaces('A').data)}</output>
  }
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <View />
        </QueryClientProvider>
      )
    )
    await vi.waitFor(() => expect(node.textContent).toContain('derived'))
    const data = JSON.parse(node.textContent!)
    expect(data.map((row: any) => [row.id, row.isOwner])).toEqual([
      ['derived', false],
      ['personal', true],
    ])
  } finally {
    await act(async () => root.unmount())
    client.clear()
    vi.unstubAllGlobals()
  }
})
