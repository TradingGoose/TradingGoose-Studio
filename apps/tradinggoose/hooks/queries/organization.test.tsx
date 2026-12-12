/** @vitest-environment jsdom */
import { act } from 'react'
import { QueryClient, QueryClientProvider, useMutation } from '@tanstack/react-query'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import {
  organizationKeys,
  organizationMutationOptions,
  useCurrentOrganizationAccessState,
  useOrganization,
  useOrganizationBilling,
  useOrganizationBillingWorkspaces,
} from './organization'

const client = vi.hoisted(() => ({
  getFullOrganization: vi.fn(),
  create: vi.fn(),
  setActive: vi.fn(),
  updateUser: vi.fn(),
}))
vi.mock('@/lib/auth-client', () => ({
  client: { organization: client, updateUser: client.updateUser },
}))
const deferred = <T,>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it.each([
  [true, 'owner', true, true],
  [true, 'admin', true, true],
  [true, 'member', true, false],
  [true, 'owner', false, false],
  [true, 'admin', false, false],
  [false, 'owner', false, true],
  [false, 'admin', false, true],
  [false, 'member', true, false],
] as const)(
  'SSO navigation and selection share team access (billing=%s, role=%s, tier=%s)',
  async (billingEnabled, role, canConfigureSso, allowed) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const queryClient = new QueryClient()
    queryClient.setQueryData(organizationKeys.lists(), {
      organizations: [{ id: 'A' }, { id: 'B' }],
      activeOrganization: null,
      billingData: { data: { billingEnabled } },
    })
    const pending = deferred<Response>()
    const fetch = vi.fn(async (url: string) =>
      url.endsWith('id=A')
        ? Response.json({ data: { organizationId: 'A', billingEnabled }, userRole: 'member' })
        : pending.promise
    )
    vi.stubGlobal('fetch', fetch)
    const node = document.createElement('div')
    const root = createRoot(node)
    function Access() {
      const access = useCurrentOrganizationAccessState()
      useOrganizationBilling('B')
      return (
        <output>
          {JSON.stringify({
            open: access.canOpenSso,
            teams: access.ssoOrganizations.map((org) => org.id),
          })}
        </output>
      )
    }
    try {
      await act(async () =>
        root.render(
          <QueryClientProvider client={queryClient}>
            <Access />
          </QueryClientProvider>
        )
      )
      expect(JSON.parse(node.textContent!)).toEqual({ open: false, teams: [] })
      await act(async () =>
        pending.resolve(
          Response.json({
            data: {
              organizationId: 'B',
              billingEnabled,
              subscriptionTier: { ownerType: 'organization', canConfigureSso },
            },
            userRole: role,
          })
        )
      )
      await vi.waitFor(() =>
        expect(JSON.parse(node.textContent!)).toEqual({
          open: allowed,
          teams: allowed ? ['B'] : [],
        })
      )
      expect(fetch).toHaveBeenCalledTimes(2)
      await act(async () => queryClient.setQueryData(organizationKeys.billing('B'), null))
      await vi.waitFor(() =>
        expect(JSON.parse(node.textContent!)).toEqual({ open: false, teams: [] })
      )
      expect(client.setActive).not.toHaveBeenCalled()
    } finally {
      await act(async () => root.unmount())
      queryClient.clear()
    }
  }
)

it('A9 delayed team A details, billing and workspaces never render under B; mutation completion stays A-scoped', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const held = deferred<any>()
  const mutation = deferred<Response>()
  client.getFullOrganization.mockImplementation(async ({ query }: any) => {
    if (query.organizationId === 'A') await held.promise
    return { data: { id: query.organizationId, name: query.organizationId } }
  })
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') return mutation.promise
    const id = url.includes('/A/') || url.includes('id=A') ? 'A' : 'B'
    if (id === 'A') await held.promise
    return Response.json(
      url.includes('/members')
        ? { members: [{ userId: id }] }
        : url.includes('/workspaces')
          ? { data: { organizationId: id, workspaces: [{ id }] } }
          : { data: { organizationId: id }, userRole: id === 'A' ? 'owner' : 'member' }
    )
  })
  vi.stubGlobal('fetch', fetch)
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
  const rootNode = document.createElement('div')
  const root = createRoot(rootNode)
  let update: (() => void) | undefined
  function Scope({ id }: { id: string }) {
    const org = useOrganization(id).data
    const billing = useOrganizationBilling(id).data
    const workspaces = useOrganizationBillingWorkspaces(id).data
    const change = useMutation(organizationMutationOptions.updateProfile(queryClient))
    update = () =>
      change.mutate({ organizationId: id, name: 'Edited A', slug: 'team-a', logo: '/avatar.png' })
    return <output>{JSON.stringify({ org, billing, workspaces })}</output>
  }
  const render = (id: string) =>
    act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Scope id={id} />
        </QueryClientProvider>
      )
    })
  try {
    await render('A')
    await act(async () => update!())
    await render('B')
    await vi.waitFor(() => expect(rootNode.textContent).toContain('"organizationId":"B"'))
    expect(rootNode.textContent).not.toContain('"A"')
    expect(rootNode.textContent).toContain('"userRole":"member"')
    await act(async () => {
      held.resolve({})
      mutation.resolve(Response.json({ success: true }))
    })
    await vi.waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith({ queryKey: organizationKeys.detail('A') })
    )
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: organizationKeys.detail('B') })
    expect(rootNode.textContent).not.toContain('"A"')
    expect(fetch).toHaveBeenCalledWith(
      '/api/organizations/A',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ name: 'Edited A', slug: 'team-a', logo: '/avatar.png' }),
      })
    )
    expect(client.setActive).not.toHaveBeenCalled()
  } finally {
    await act(async () => root.unmount())
    queryClient.clear()
  }
})

it('A10 creates repeated and non-Latin names with entered slugs and keeps the active organization unchanged', async () => {
  client.create.mockResolvedValue({ data: { id: 'B' } })
  const queryClient = new QueryClient()
  try {
    const profiles = [
      { name: 'Same name', slug: 'first-team' },
      { name: 'Same name', slug: 'second-team' },
      { name: '🔥', slug: 'chosen_team' },
    ]
    for (const profile of profiles) {
      await queryClient
        .getMutationCache()
        .build(queryClient, organizationMutationOptions.createOrganization(queryClient))
        .execute({ ...profile, logo: '/team.png' })
    }
    const inputs = client.create.mock.calls.map(([input]) => input)
    expect(inputs.map(({ name, slug }) => ({ name, slug }))).toEqual(profiles)
    for (const input of inputs)
      expect(input).toMatchObject({ keepCurrentActiveOrganization: true, logo: '/team.png' })
    expect(client.setActive).not.toHaveBeenCalled()
    expect(client.updateUser).not.toHaveBeenCalled()
  } finally {
    queryClient.clear()
  }
})
