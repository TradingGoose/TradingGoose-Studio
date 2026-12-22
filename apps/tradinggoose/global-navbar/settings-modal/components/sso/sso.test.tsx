/** @vitest-environment jsdom */
import { act, type ComponentProps, type ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { organizationClient } from 'better-auth/client/plugins'
import { createAuthClient } from 'better-auth/react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SSO } from './sso'

const f = vi.hoisted(() => ({
  active: null as string | null,
  eligible: ['A', 'B', 'C'],
  loading: false,
  setActive: vi.fn(),
  useSession: vi.fn(),
  refetch: vi.fn(),
  session: vi.fn(),
  requestDomainVerification: vi.fn(),
  verifyDomain: vi.fn(),
  fetch: vi.fn(),
}))

vi.mock('@/components/ui', () => ({
  Alert: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  AlertDescription: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Button: (props: ComponentProps<'button'>) => <button {...props} />,
  Input: (props: ComponentProps<'input'>) => <input {...props} />,
  Label: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}))
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: () => <div>loading</div> }))
vi.mock('@/lib/urls/utils', () => ({ getBaseUrl: () => 'https://example.com' }))
vi.mock('@/lib/auth-client', () => ({
  client: {
    useSession: f.useSession,
    getSession: f.session,
    organization: { setActive: f.setActive },
    sso: { requestDomainVerification: f.requestDomainVerification, verifyDomain: f.verifyDomain },
  },
}))
vi.mock('@/hooks/queries/organization', () => ({
  organizationKeys: { all: ['organizations'] },
  useSsoOrganizations: () => ({
    isLoading: f.loading,
    organizations: f.eligible.map((id) => ({ id, name: `Team ${id}` })),
  }),
}))

const headers = (id: string) => ({ 'x-sso-organization-id': id })
const providers = (organizationId: string) =>
  Response.json({
    providers: [
      {
        organizationId,
        id: organizationId,
        providerId: 'okta',
        providerType: 'oidc',
        domainVerified: false,
        domain: 'example.com,example.org',
        issuer: `https://${organizationId}.example.com`,
      },
    ],
  })
const listing = '/api/auth/sso/providers'
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

let root: Root
let container: HTMLDivElement
let cache: QueryClient
const publishSession = () =>
  root.render(
    <QueryClientProvider client={cache}>
      <SSO />
    </QueryClientProvider>
  )
const render = () => act(async () => publishSession())
const team = () => container.querySelector<HTMLSelectElement>('#sso-team')!
async function change(id: string, value: string) {
  const input = container.querySelector<HTMLInputElement | HTMLSelectElement>(`#${id}`)!
  const select = input instanceof HTMLSelectElement
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!
  await act(async () => {
    setter.call(input, value)
    input.dispatchEvent(new Event(select ? 'change' : 'input', { bubbles: true }))
  })
}
const choose = (id: string) => change('sso-team', id)
async function click(name: string) {
  const button = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === name
  )!
  expect(button.disabled).toBe(false)
  await act(async () => button.click())
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('fetch', f.fetch)
  f.active = null
  f.useSession.mockImplementation(() => ({
    data: { session: { id: 'sid', activeOrganizationId: f.active } },
    refetch: f.refetch,
  }))
  f.loading = false
  f.eligible = ['A', 'B', 'C']
  f.fetch.mockImplementation(async (_url, { headers }) =>
    providers(headers['x-sso-organization-id'])
  )
  f.setActive.mockImplementation(async ({ organizationId }) => {
    f.active = organizationId
    // Better Auth publishes a session update on successful setActive.
    publishSession()
    return { data: { id: organizationId } }
  })
  f.session.mockImplementation(async () => ({
    data: { session: { activeOrganizationId: f.active } },
  }))
  cache = new QueryClient()
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  cache.clear()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('keeps confirmed B when the native session hook finishes an older A read', async () => {
  vi.useFakeTimers()
  const activateB = deferred<void>()
  const hookA = deferred<void>()
  const reads: string[] = []
  const native = createAuthClient({
    baseURL: 'https://example.com/api/auth',
    plugins: [organizationClient()],
    fetchOptions: {
      customFetchImpl: async (input, init) => {
        const url = new URL(String(input))
        if (url.pathname.endsWith('/organization/set-active')) {
          const { organizationId } = JSON.parse(String(init?.body))
          if (organizationId === 'B') await activateB.promise
          f.active = organizationId
          return Response.json({ id: organizationId })
        }
        expect(url.pathname).toBe('/api/auth/get-session')
        const activeOrganizationId = f.active
        const fresh = url.searchParams.get('disableCookieCache') === 'true'
        if (!fresh && activeOrganizationId === 'A') {
          reads.push('hook A')
          await hookA.promise
        }
        if (fresh && activeOrganizationId === 'B') reads.push('fresh B')
        return Response.json({ user: { id: 'user' }, session: { id: 'sid', activeOrganizationId } })
      },
    },
  })
  f.useSession.mockImplementation(native.useSession)
  f.setActive.mockImplementation((params) => native.organization.setActive(params))
  f.session.mockImplementation((params) => native.getSession(params))
  await render()
  await act(async () => vi.advanceTimersByTimeAsync(0))
  await choose('A')
  await choose('B')
  // Better Auth schedules the session signal 10ms after setActive.
  await act(async () => vi.advanceTimersByTimeAsync(10))
  expect(reads).toEqual(['hook A'])
  await act(async () => activateB.resolve())
  expect(reads).toContain('fresh B')
  await act(async () => hookA.resolve())
  await act(async () => vi.advanceTimersByTimeAsync(10))
  expect(team().value).toBe('B')
  expect(f.fetch).toHaveBeenLastCalledWith(listing, { headers: headers('B') })
  expect(container.textContent).toContain('https://B.example.com')
})

it.each([null, 'ineligible'])('requires explicit selection with active team %s', async (active) => {
  f.active = active
  await render()
  expect(team().value).toBe('')
  expect([...team().options].map((item) => item.value)).toEqual(['', 'A', 'B', 'C'])
  expect(f.setActive).not.toHaveBeenCalled()
  expect(f.fetch).not.toHaveBeenCalled()
  await choose('B')
  expect(f.setActive).toHaveBeenCalledExactlyOnceWith({ organizationId: 'B' })
  expect(f.session).toHaveBeenCalledExactlyOnceWith({ query: { disableCookieCache: true } })
  expect(f.fetch).toHaveBeenCalledExactlyOnceWith(listing, { headers: headers('B') })
  expect(container.textContent).toContain('https://B.example.com')
})

it.each([false, true])(
  'resolves the active team last without overriding a user choice (%s)',
  async (chooseB) => {
    f.active = 'A'
    f.eligible = ['B']
    f.loading = true
    await render()
    expect(team().value).toBe('')
    if (chooseB) await choose('B')
    f.eligible = ['A', 'B']
    f.loading = false
    await render()
    const selected = chooseB ? 'B' : 'A'
    expect(team().value).toBe(selected)
    expect(f.setActive).toHaveBeenCalledTimes(chooseB ? 1 : 0)
    expect(f.fetch).toHaveBeenCalledExactlyOnceWith(listing, { headers: headers(selected) })
  }
)

it('confirms an eligible active default and binds token and DNS operations to it', async () => {
  f.active = 'A'
  await render()
  expect(team().value).toBe('A')
  expect(f.setActive).not.toHaveBeenCalled()
  expect(f.session).toHaveBeenCalledExactlyOnceWith({ query: { disableCookieCache: true } })
  expect(container.textContent).toContain('_better-auth-token-okta.example.com')
  expect(container.textContent).toContain('_better-auth-token-okta.example.org')
  f.requestDomainVerification.mockResolvedValue({
    data: { domainVerificationToken: 'fixture-dns-token' },
  })
  f.verifyDomain.mockResolvedValue({ error: null })
  await click('Get verification token')
  expect(container.textContent).toContain('fixture-dns-token')
  await click('Verify domain')
  for (const method of [f.requestDomainVerification, f.verifyDomain]) {
    expect(method).toHaveBeenCalledExactlyOnceWith({
      providerId: 'okta',
      fetchOptions: { headers: headers('A') },
    })
  }
  expect(container.textContent).toContain('Domain verified')
  expect(container.textContent).not.toContain('fixture-dns-token')
})

it('rejects mismatched default, activation and session responses until explicit confirmation', async () => {
  f.active = 'A'
  f.session.mockResolvedValueOnce({ data: { session: { activeOrganizationId: 'B' } } })
  await render()
  expect(f.setActive).not.toHaveBeenCalled()
  expect(team().value).toBe('')
  f.setActive.mockResolvedValueOnce({ data: { id: 'A' } })
  await choose('B')
  expect(team().value).toBe('')
  f.session.mockResolvedValueOnce({ data: { session: { activeOrganizationId: 'A' } } })
  await choose('B')
  expect(f.fetch).not.toHaveBeenCalled()
  await choose('B')
  expect(f.fetch).toHaveBeenCalledExactlyOnceWith(listing, { headers: headers('B') })
})

it.each(['success', 'failure'])(
  'serializes rapid activation after %s and skips superseded choices',
  async (outcome) => {
    const first = deferred<unknown>()
    f.setActive.mockReturnValueOnce(first.promise)
    await render()
    await choose('A')
    await choose('C')
    await choose('B')
    expect(f.setActive).toHaveBeenCalledOnce()
    expect(f.fetch).not.toHaveBeenCalled()
    await act(async () =>
      first.resolve(outcome === 'success' ? { data: { id: 'A' } } : { error: { message: 'stale' } })
    )
    expect(f.setActive.mock.calls).toEqual([[{ organizationId: 'A' }], [{ organizationId: 'B' }]])
    expect(f.fetch).toHaveBeenCalledExactlyOnceWith(listing, { headers: headers('B') })
    expect(container.textContent).not.toContain('stale')
  }
)

it('ignores stale session confirmation and hides access lost externally without selecting a different team', async () => {
  const delayed = deferred<unknown>()
  f.active = 'A'
  f.session.mockReturnValueOnce(delayed.promise)
  await render()
  await choose('B')
  await act(async () => delayed.resolve({ data: { session: { activeOrganizationId: 'A' } } }))
  expect(f.fetch).toHaveBeenCalledExactlyOnceWith(listing, { headers: headers('B') })
  f.active = 'C'
  await render()
  expect(team().value).toBe('')
  expect(container.textContent).not.toContain('example.com')
  f.active = 'B'
  await render()
  expect(f.fetch).toHaveBeenCalledOnce()
  await choose('B')
  f.eligible = ['A']
  await render()
  expect(team().value).toBe('')
  expect(container.textContent).not.toContain('example.com')
  f.eligible = []
  await render()
  expect(team()).toBeNull()
})

it.each(['list', 'token', 'verify'])(
  'ignores a delayed %s reply for the previous team',
  async (action) => {
    const pending = deferred<unknown>()
    f.active = 'A'
    if (action === 'list') f.fetch.mockReturnValueOnce(pending.promise)
    await render()
    if (action !== 'list') {
      const token = action === 'token'
      const method = token ? f.requestDomainVerification : f.verifyDomain
      method.mockReturnValueOnce(pending.promise)
      await click(token ? 'Get verification token' : 'Verify domain')
    }
    await choose('B')
    await act(async () =>
      pending.resolve(
        action === 'list' ? providers('A') : { data: { domainVerificationToken: 'old-token' } }
      )
    )
    expect(container.textContent).toContain('https://B.example.com')
    expect(container.textContent).not.toMatch(/old-token|Domain verified|https:\/\/A/)
  }
)

it('discards a late confirmation when the active session has already moved away', async () => {
  const delayed = deferred<unknown>()
  f.session.mockReturnValueOnce(delayed.promise)
  await render()
  await choose('A')
  f.active = 'B'
  await render()
  await act(async () => delayed.resolve({ data: { session: { activeOrganizationId: 'A' } } }))
  f.active = 'A'
  await render()
  expect(f.fetch).not.toHaveBeenCalled()
  expect(team().value).toBe('')
})

it('discards the previous team’s form and secrets when both teams have no providers', async () => {
  f.active = 'A'
  f.fetch.mockImplementation(async () => Response.json({ providers: [] }))
  await render()
  await change('client-secret', 'A-secret')
  await change('domain', 'team-a.example')
  await choose('B')
  for (const id of ['client-secret', 'domain']) {
    expect(container.querySelector<HTMLInputElement>(`#${id}`)?.value).toBe('')
  }
})

it.each(['complete', 'delayed'])(
  'keeps %s registration and provider reload on the submitted team',
  async (mode) => {
    const pending = deferred<Response>()
    f.active = 'A'
    f.fetch
      .mockResolvedValueOnce(Response.json({ providers: [] }))
      .mockReturnValueOnce(pending.promise)
    await render()
    await change('provider-id', 'okta')
    await change('issuer-url', 'https://issuer.example.com')
    await change('domain', 'example.com')
    await change('client-id', 'app')
    await change('client-secret', 'secret')
    await click('Configure SSO Provider')
    expect(f.fetch).toHaveBeenNthCalledWith(
      2,
      '/api/auth/sso/register',
      expect.objectContaining({
        method: 'POST',
        headers: { ...headers('A'), 'Content-Type': 'application/json' },
      })
    )
    if (mode === 'delayed') await choose('B')
    await act(async () =>
      pending.resolve(Response.json({ providerId: 'okta', domainVerificationToken: 'A-token' }))
    )
    expect(f.fetch).toHaveBeenCalledTimes(3)
    expect(f.fetch).toHaveBeenLastCalledWith(listing, {
      headers: headers(mode === 'delayed' ? 'B' : 'A'),
    })
    if (mode === 'complete') expect(container.textContent).toContain('A-token')
    else {
      expect(container.textContent).toContain('https://B.example.com')
      expect(container.textContent).not.toContain('A-token')
    }
  }
)
