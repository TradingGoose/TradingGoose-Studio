/**
 * @vitest-environment jsdom
 */

import type React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import messages from '@/i18n/messages/en.json'

const organization = {
  getFullOrganization: vi.fn(async () => ({ data: { id: 'A' } })),
  getInvitation: vi.fn(),
  setActive: vi.fn(),
}
const mockPush = vi.fn()
const mockFetch = vi.fn()
const mockSearchParamsValues = {
  error: null as string | null,
  new: null as string | null,
  token: 'workspace-token' as string | null,
}
const mockSearchParams = {
  get: (key: string) => mockSearchParamsValues[key as keyof typeof mockSearchParamsValues] ?? null,
}
const session = { user: { id: 'user-1' }, session: { activeOrganizationId: 'A' } }
const mockSession = { data: session as typeof session | null, isPending: false }
const mockInvitationResponse = {
  ok: true,
  json: vi.fn(async () => ({
    workspaceName: 'Signals',
  })),
}
let mockInviteId = 'invitation-1'
let lastStatusCardProps: {
  type?: string
  description?: string
  actions?: Array<{
    label: string
    onClick: () => void | Promise<void>
  }>
} | null = null

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: mockInviteId }),
  useSearchParams: () => mockSearchParams,
}))

vi.mock('@/i18n/navigation', () => ({
  useRouter: () => ({
    push: mockPush,
  }),
}))

vi.mock('@/lib/auth-client', () => ({
  client: { organization },
  useSession: () => mockSession,
}))

vi.mock('@/lib/logs/console/logger', () => ({
  createLogger: () => ({
    error: vi.fn(),
    warn: vi.fn(),
  }),
}))

vi.mock('@/app/invite/components', () => ({
  InviteLayout: ({ children }: { children: React.ReactNode }) => (
    <div data-testid='invite-layout'>{children}</div>
  ),
  InviteStatusCard: (props: typeof lastStatusCardProps) => {
    lastStatusCardProps = props
    return <div data-testid='invite-status-card'>{props?.type}</div>
  },
}))

describe('Invite page acceptance', () => {
  let container: HTMLDivElement
  let root: Root
  const reactActEnvironment = globalThis as typeof globalThis & {
    IS_REACT_ACT_ENVIRONMENT?: boolean
  }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.resetModules()
    reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true
    mockInviteId = 'invitation-1'
    mockSession.data = session
    mockSession.isPending = false
    mockSearchParamsValues.error = null
    mockSearchParamsValues.new = null
    mockSearchParamsValues.token = 'workspace-token'
    lastStatusCardProps = null
    sessionStorage.clear()
    window.history.replaceState(
      {},
      '',
      'http://localhost:3000/es/invite/invitation-1?token=workspace-token'
    )
    vi.spyOn(console, 'error').mockImplementation(() => {})
    mockFetch.mockResolvedValue(mockInvitationResponse)
    vi.stubGlobal('fetch', mockFetch)
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    if (root) {
      act(() => {
        root.unmount()
      })
    }
    container?.remove()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = false
  })

  it.each([
    [200, {}, null],
    [403, { error: 'Invitation recipient mismatch' }, 'email-mismatch'],
    [403, { code: 'ORGANIZATION_MEMBERSHIP_LIMIT_REACHED' }, 'member-limit'],
    [400, { error: 'expired' }, 'expired'],
    [400, { error: 'Invitation already processed' }, 'already-processed'],
    [400, { error: 'You are already a member of this organization' }, 'already-member'],
    [404, { error: 'Invitation not found' }, 'invalid-invitation'],
  ] as const)('accepts team B from team A only on success (%i %j)', async (status, body, code) => {
    const Invite = (await import('./invite')).default
    const cache = (await import('@/app/query-provider')).getQueryClient()
    const key = (await import('@/hooks/queries/organization')).organizationKeys.lists()
    cache.setQueryData(key, { organizations: [], billingEnabled: true })
    mockFetch.mockResolvedValueOnce(new Response(null, { status: 404 }))
    organization.getInvitation.mockResolvedValueOnce({
      data: { organizationId: 'B', organizationName: 'Design' },
    })
    await act(async () => root.render(<Invite />))
    expect(organization.getInvitation).toHaveBeenCalledExactlyOnceWith({
      query: { id: mockInviteId },
    })
    expect(organization.getFullOrganization).not.toHaveBeenCalled()
    expect(lastStatusCardProps?.description).toContain('Design')
    expect(organization.setActive).not.toHaveBeenCalled()

    vi.useFakeTimers()
    mockFetch.mockResolvedValueOnce(Response.json(body, { status }))
    await act(async () => lastStatusCardProps?.actions?.[0].onClick())
    expect(mockFetch).toHaveBeenLastCalledWith(
      '/api/organizations/B/invitations/invitation-1',
      expect.objectContaining({ method: 'PUT', body: JSON.stringify({ status: 'accepted' }) })
    )
    vi.advanceTimersByTime(2000)
    expect(cache.getQueryState(key)?.isInvalidated).toBe(!code)
    cache.clear()
    if (code) {
      expect(lastStatusCardProps?.description).toBe(messages.invite.errors[code])
      expect(organization.setActive).not.toHaveBeenCalled()
      expect(mockPush).not.toHaveBeenCalled()
    } else {
      expect(organization.setActive).toHaveBeenCalledExactlyOnceWith({ organizationId: 'B' })
      expect(lastStatusCardProps?.type).toBe('success')
      expect(mockPush).toHaveBeenCalledExactlyOnceWith('/workspace')
    }
  })

  it('keeps a native recipient mismatch from reaching acceptance', async () => {
    const Invite = (await import('./invite')).default
    mockFetch.mockResolvedValueOnce(new Response(null, { status: 404 }))
    organization.getInvitation.mockResolvedValueOnce({
      error: { code: 'YOU_ARE_NOT_THE_RECIPIENT_OF_THE_INVITATION' },
    })
    await act(async () => root.render(<Invite />))
    expect(lastStatusCardProps?.description).toBe(messages.invite.errors['email-mismatch'])
    expect(mockFetch).toHaveBeenCalledOnce()
    expect(organization.setActive).not.toHaveBeenCalled()
  })

  it('navigates through the canonical workspace invitation API path for non-default locales', async () => {
    const Invite = (await import('./invite')).default
    const originalWindow = window
    const mockLocationAssign = vi.fn()

    await act(async () => {
      root.render(<Invite />)
      await flush()
      await flush()
      await flush()
    })

    expect(mockFetch).toHaveBeenCalledWith('/api/workspaces/invitations/invitation-1', {
      method: 'GET',
    })
    expect(lastStatusCardProps?.type).toBe('invitation')

    const acceptAction = lastStatusCardProps?.actions?.[0]

    expect(acceptAction).toBeDefined()

    vi.stubGlobal(
      'window',
      new Proxy(originalWindow, {
        get(target, property, receiver) {
          if (property === 'location') {
            return { assign: mockLocationAssign }
          }

          return Reflect.get(target, property, receiver)
        },
      })
    )

    await act(async () => {
      await acceptAction?.onClick()
    })

    expect(mockLocationAssign).toHaveBeenCalledWith(
      '/api/workspaces/invitations/invitation-1?token=workspace-token'
    )
  })

  it('uses canonical auth callback URLs for signed-out invite flows', async () => {
    mockSession.data = null

    const Invite = (await import('./invite')).default

    await act(async () => {
      root.render(<Invite />)
      await flush()
      await flush()
    })

    expect(lastStatusCardProps?.type).toBe('login')

    const signInAction = lastStatusCardProps?.actions?.[0]

    expect(signInAction).toBeDefined()

    await act(async () => {
      await signInAction?.onClick()
    })

    expect(mockPush).toHaveBeenCalledWith(
      '/login?callbackUrl=%2Finvite%2Finvitation-1%3Ftoken%3Dworkspace-token&invite_flow=true'
    )
  })
})
