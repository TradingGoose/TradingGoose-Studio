/** @vitest-environment jsdom */
import { act } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  organizationKeys,
  organizationMutationOptions,
  useAdministeredOrganizations,
  useAvailableOrganizationBillingWorkspaces,
  useCurrentOrganizationAccessState,
  useOrganization,
  useOrganizationBilling,
  useOrganizationBillingWorkspaces,
  useSsoOrganizations,
} from './organization'
import { useWorkspaceSettings } from './workspace'

const organization = vi.hoisted(() => ({
  list: vi.fn(),
  getFullOrganization: vi.fn(),
  create: vi.fn(),
  setActive: vi.fn(),
}))
let activeOrganizationId: string | null
vi.mock('@/lib/auth-client', () => ({
  client: { organization },
  useSession: () => ({ data: { session: { activeOrganizationId } } }),
}))

let root: Root
let container: HTMLDivElement
let queryClient: QueryClient
let access: ReturnType<typeof useCurrentOrganizationAccessState>
let eligible: string[]
let administered: string[]
function Settings({ enabled }: { enabled: boolean }) {
  access = useCurrentOrganizationAccessState({ enabled })
  eligible = useSsoOrganizations({ enabled }).organizations.map((team) => team.id)
  administered = useAdministeredOrganizations({ enabled }).organizations.map((team) => team.id)
  return null
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  container = document.createElement('div')
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  queryClient.clear()
  vi.unstubAllGlobals()
})

async function render(enabled = true, child = <Settings enabled={enabled} />) {
  await act(async () =>
    root.render(<QueryClientProvider client={queryClient}>{child}</QueryClientProvider>)
  )
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))
}

function team(id: string, role: string, canConfigureSso = true) {
  return { id, name: 'Design', role, canConfigureSso }
}

function memberships(
  active: string | null,
  organizations: ReturnType<typeof team>[],
  billingEnabled = true
) {
  activeOrganizationId = active
  const read = vi.fn(async () => Response.json({ billingEnabled, organizations }))
  vi.stubGlobal('fetch', read)
  return read
}

it.each([null, 'A', 'unrelated'])(
  'offers every administered team for transfer and filters SSO separately (active %s)',
  async (active) => {
    memberships(active, [
      team('A', 'member'),
      team('B', 'admin'),
      team('C', 'owner'),
      team('D', 'admin', false),
      team('E', 'member', false),
      team('F', 'unknown'),
      team('G', 'owner', false),
    ])
    await render()
    expect(eligible).toEqual(['B', 'C'])
    expect(administered).toEqual(['B', 'C', 'D', 'G'])
    expect(access).toEqual({
      billingEnabled: true,
      canCreateOrganization: true,
      canOpenTeamSettings: true,
      canManageOrganization: false,
      canConfigureSso: true,
    })
    expect(organization.list).not.toHaveBeenCalled()
    expect(organization.getFullOrganization).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/billing?context=navigation', {
      signal: expect.any(AbortSignal),
    })
  }
)

it('distinguishes an empty list from an invalid response', async () => {
  const read = memberships(null, [])
  await render()
  expect(read).toHaveBeenCalledOnce()
  expect(access.canCreateOrganization).toBe(true)
  read.mockResolvedValueOnce(Response.json({ billingEnabled: true, organizations: [null] }))
  const queryKey = organizationKeys.lists()
  await act(async () => queryClient.invalidateQueries({ queryKey }))
  await render()
  expect(queryClient.getQueryState(queryKey)?.status).toBe('error')
  expect(access.canOpenTeamSettings).toBe(false)
})

it('keeps active team management when every SSO team is ineligible', async () => {
  memberships('A', [team('A', 'admin', false), team('B', 'member')])
  await render()
  expect(eligible).toEqual([])
  expect(access).toMatchObject({ canManageOrganization: true, canConfigureSso: false })
})

it('bypasses tier checks only for owners and admins with billing disabled', async () => {
  const teams = Array.from({ length: 100 }, (_, i) => team(String(i), 'member', false))
  memberships(null, [...teams, team('A', 'owner')], false)
  await render()
  expect(fetch).toHaveBeenCalledOnce()
  expect(administered).toEqual(['A'])
  expect(eligible).toEqual(['A'])
  expect(access).toMatchObject({
    billingEnabled: false,
    canConfigureSso: true,
    canCreateOrganization: false,
    canOpenTeamSettings: true,
  })
})

it('refreshes role and SSO eligibility together and ignores cached access when disabled', async () => {
  const teams = [team('A', 'owner'), team('B', 'admin')]
  const read = memberships('B', teams)
  await render(false)
  expect(fetch).not.toHaveBeenCalled()
  await render()
  expect(eligible).toEqual(['A', 'B'])
  expect(access.canManageOrganization).toBe(true)
  teams[0].canConfigureSso = false
  teams[1].role = 'member'
  const other = organizationKeys.billing('A')
  queryClient.setQueryData(other, {})
  read.mockResolvedValueOnce(Response.json({ data: { workspaceIds: [], removedBy: 'me' } }))
  await act(async () => {
    await queryClient
      .getMutationCache()
      .build(queryClient, organizationMutationOptions.removeMember(queryClient))
      .execute({ orgId: 'B', memberId: 'peer' })
  })
  expect(queryClient.getQueryState(other)?.isInvalidated).toBe(false)
  await render()
  expect(eligible).toEqual([])
  expect(administered).toEqual(['A'])
  expect(access.canManageOrganization).toBe(false)
  await render(false)
  expect(eligible).toEqual([])
  expect(administered).toEqual([])
  expect(access.canConfigureSso).toBe(false)
})

it('opens management for ordinary members and drops failed list data', async () => {
  const read = memberships(null, [team('A', 'member', false)], false)
  await render()
  expect(access).toMatchObject({ canOpenTeamSettings: true, canManageOrganization: false })
  read.mockResolvedValueOnce(new Response(null, { status: 403 }))
  await act(async () => queryClient.invalidateQueries({ queryKey: organizationKeys.lists() }))
  await render()
  expect(access.canOpenTeamSettings).toBe(false)
  expect(queryClient.getQueryState(organizationKeys.lists())?.status).toBe('error')
})

it('supersedes list reads on creation and self-removal without changing session selection', async () => {
  const a = team('A', 'member', false)
  const b = team('B', 'owner')
  const read = memberships('A', [a])
  await render()
  const created = { id: 'B', name: 'Design', slug: 'design' }
  organization.create.mockResolvedValue({ data: created })
  const queryKey = organizationKeys.lists()
  const list = () =>
    queryClient.getQueryData<{ organizations: (typeof a)[] }>(queryKey)?.organizations
  async function duringListRead(mutation: () => Promise<unknown>, after: (typeof a)[]) {
    let finish!: () => void
    const old = list()
    let provisional: ReturnType<typeof list>
    read
      .mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => {
          finish = resolve
        })
        return Response.json({ billingEnabled: true, organizations: old })
      })
      .mockImplementationOnce(async () => {
        provisional = list()
        return Response.json({ billingEnabled: true, organizations: after })
      })
    await act(async () => {
      const before = queryClient.invalidateQueries({ queryKey })
      await mutation()
      finish()
      await before
    })
    await render()
    expect(provisional).toEqual(
      after.length === 2 ? [a, { ...b, role: null, canConfigureSso: false }] : [b]
    )
    expect(list()).toEqual(after)
    expect(eligible).toEqual(['B'])
  }
  const mutations = queryClient.getMutationCache()
  await duringListRead(
    () =>
      mutations
        .build(queryClient, organizationMutationOptions.saveProfile(queryClient))
        .execute({ name: 'Design', slug: 'design' }),
    [a, b]
  )
  expect(organization.create).toHaveBeenCalledExactlyOnceWith({
    name: 'Design',
    slug: 'design',
    keepCurrentActiveOrganization: true,
  })
  expect(organization.setActive).not.toHaveBeenCalled()
  queryClient.setQueryData(organizationKeys.detail('A'), { id: 'A' })
  vi.stubGlobal('fetch', (url: string, init: RequestInit) =>
    url === '/api/organizations/A/members/me' && init.method === 'DELETE'
      ? Response.json({ data: { workspaceIds: [], removedBy: 'me' } })
      : read()
  )
  await duringListRead(
    () =>
      mutations
        .build(queryClient, organizationMutationOptions.removeMember(queryClient))
        .execute({ orgId: 'A', memberId: 'me' }),
    [b]
  )
  expect(queryClient.getQueryData(organizationKeys.detail('A'))).toBeUndefined()
})

it('refreshes only the saved profile and list, superseding pending first reads without a mounted editor', async () => {
  const { lists, detail, billing, members } = organizationKeys
  const target = [lists(), detail('B'), billing('B')]
  const other = [detail('A'), billing('A'), members('B')]
  for (const key of other) queryClient.setQueryData(key, {})
  let finish!: () => void
  const stale = new Promise<void>((resolve) => {
    finish = resolve
  }).then(() => 'old')
  const reads = target.map((queryKey) =>
    queryClient.prefetchQuery({ queryKey, queryFn: () => stale })
  )
  const original = { id: 'B', name: 'Old', slug: 'design' }
  const data = { ...original, name: 'New' }
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ data }))
  )
  await queryClient
    .getMutationCache()
    .build(queryClient, organizationMutationOptions.saveProfile(queryClient))
    .execute({ organization: original, name: data.name, slug: data.slug })
  expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/organizations/B', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'New' }),
  })
  finish()
  await Promise.all(reads)
  for (const key of target)
    expect(queryClient.getQueryState(key)).toMatchObject({ data: undefined, isInvalidated: true })
  for (const key of other) expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false)
})

it('discards old detail and shared billing reads across A → B → A', async () => {
  const report = (organizationId: string, userRole: string) => ({
    userRole,
    data: { organizationId },
  })
  let finish!: () => void
  const waiting = new Promise<void>((resolve) => {
    finish = resolve
  })
  organization.getFullOrganization
    .mockReturnValueOnce(waiting.then(() => ({ data: { id: 'A', name: 'old' } })))
    .mockImplementation(({ query }) => ({ data: { id: query.organizationId, name: 'current' } }))
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockReturnValueOnce(waiting.then(() => Response.json(report('A', 'owner'))))
      .mockImplementation(async (url: string) =>
        Response.json(report(url.split('id=')[1], 'member'))
      )
  )
  function View({ id }: { id: string }) {
    useOrganizationBilling('A')
    const selected = useOrganization(id)
    const summary = useOrganizationBilling(id)
    return `${selected.data?.name} / ${summary.data?.userRole}`
  }
  await render(true, <View id='A' />)
  await render(true, <View id='B' />)
  await render(true, <View id='A' />)
  finish()
  await render(true, <View id='A' />)
  expect(container.textContent).toBe('current / member')
  expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toEqual(
    ['A', 'B', 'A'].map((id) => `/api/billing?context=organization&id=${id}`)
  )
})

it('keeps both workspace lists scoped to the displayed team while switching', async () => {
  let finish!: () => void
  const waiting = new Promise<void>((done) => {
    finish = done
  })
  organization.getFullOrganization.mockImplementation(({ query }) => ({
    data: { id: query.organizationId },
  }))
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const name = url.split('/')[3]
      if (name === 'B') await waiting
      return Response.json({ data: { workspaces: [{ name }] } })
    })
  )
  function Lists({ id }: { id: string }) {
    useOrganization(id)
    const billed = useOrganizationBillingWorkspaces(id)
    const available = useAvailableOrganizationBillingWorkspaces(id)
    return (
      <>
        {billed.data?.workspaces[0].name}
        {available.data?.workspaces[0].name}
      </>
    )
  }
  await render(true, <Lists id='A' />)
  expect(container.textContent).toBe('AA')
  await render(true, <Lists id='B' />)
  expect(organization.getFullOrganization).toHaveBeenLastCalledWith({
    query: { organizationId: 'B' },
    fetchOptions: { signal: expect.any(AbortSignal) },
  })
  expect(container.textContent).toBe('')
  await render(true, <Lists id='A' />)
  finish()
  await render(true, <Lists id='A' />)
  expect(container.textContent).toBe('AA')
  await render(true, <Lists id='B' />)
  expect(container.textContent).toBe('BB')
})

it.each(['assignWorkspace', 'releaseWorkspace'] as const)(
  '%s discards pending first reads in workspace settings and team lists',
  async (operation) => {
    let finish!: () => void
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    const assigning = operation === 'assignWorkspace'
    const useList = assigning
      ? useAvailableOrganizationBillingWorkspaces
      : useOrganizationBillingWorkspaces
    function View() {
      const list = useList(assigning ? 'B' : 'A')
      const settings = useWorkspaceSettings('ws')
      return `${list.data?.workspaces.length} / ${settings.data?.settings?.workspace.billingOwner.type}`
    }
    let committed = false
    const reads = vi.fn()
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (init?.method) {
        committed = true
        return Response.json({})
      }
      if (url.endsWith('/permissions')) return Response.json({ users: [] })
      reads(url)
      const transferred = committed
      if (!transferred) await pending
      const billingOwner =
        transferred === assigning
          ? { type: 'organization', organizationId: 'A' }
          : { type: 'user', userId: 'owner' }
      const workspace = { id: 'ws', ownerId: 'owner', billingOwner, permissions: 'admin' }
      if (url === '/api/workspaces/ws') return Response.json({ workspace })
      return Response.json({ data: { workspaces: transferred ? [] : [workspace] } })
    })
    await render(true, <View />)
    expect(reads).toHaveBeenCalledTimes(2)
    if (assigning) await render(true, <></>)
    await act(async () => {
      await queryClient
        .getMutationCache()
        .build(queryClient, organizationMutationOptions[operation](queryClient))
        .execute({ organizationId: 'A', workspaceId: 'ws' })
      finish()
    })
    await render(true, <View />)
    expect(reads).toHaveBeenCalledTimes(4)
    expect(container.textContent).toBe(assigning ? '0 / organization' : '0 / user')
  }
)

it.each(['assignWorkspace', 'releaseWorkspace'] as const)(
  '%s refreshes every available list and only the affected billed team',
  async (operation) => {
    const target = [
      organizationKeys.availableWorkspaces('A'),
      organizationKeys.availableWorkspaces('B'),
      organizationKeys.workspaces('B'),
      organizationKeys.billing('B'),
    ]
    const other = organizationKeys.workspaces('A')
    for (const key of [...target, other]) queryClient.setQueryData(key, {})
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({}))
    )
    await queryClient
      .getMutationCache()
      .build(queryClient, organizationMutationOptions[operation](queryClient))
      .execute({ organizationId: 'B', workspaceId: 'ws' })
    for (const key of target) expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true)
    expect(queryClient.getQueryState(other)?.isInvalidated).toBe(false)
  }
)
