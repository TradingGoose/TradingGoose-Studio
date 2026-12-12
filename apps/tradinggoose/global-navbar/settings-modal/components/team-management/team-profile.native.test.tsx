/** @vitest-environment jsdom */
import { act } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { betterAuth } from 'better-auth'
import { memoryAdapter } from 'better-auth/adapters/memory'
import { organization, testUtils } from 'better-auth/plugins'
import { NextRequest } from 'next/server'
import { NextIntlClientProvider } from 'next-intl'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PUT } from '@/app/api/organizations/[id]/route'
import { organizationKeys } from '@/hooks/queries/organization'
import { getPublicCopy } from '@/i18n/public-copy'
import type { LocaleCode } from '@/i18n/utils'
import { TeamProfile } from './team-profile'

vi.unmock('next-intl')
const f = vi.hoisted(() => ({
  auth: null as any,
  headers: new Headers(),
  tables: {} as Record<string, any[]>,
  requests: [] as Array<{
    path: string
    body: any
    authorization: string | null
    status?: number
    response?: any
  }>,
  race: false,
  checkResponse: null as Response | null,
  holdCheck: null as Promise<void> | null,
  upload: vi.fn<() => Promise<Response>>(),
  blobUpload: vi.fn(),
  provider: 's3',
  directUploadSupported: true,
  presignStatus: 200,
  authorization: 'mock-authorization',
  cleanup: vi.fn(),
  holdSave: null as Promise<void> | null,
  disconnectSave: false,
  pendingSave: null as Promise<Response> | null,
}))
vi.mock('@vercel/blob/client', () => ({ upload: f.blobUpload }))
vi.mock('@/lib/auth-client', async () => {
  const { createAuthClient } = await import('better-auth/react')
  const { organizationClient } = await import('better-auth/client/plugins')
  return {
    client: createAuthClient({
      baseURL: 'http://localhost:3000',
      plugins: [organizationClient()],
      fetchOptions: { customFetchImpl: (input, init) => fetch(input, init) },
    }),
  }
})
vi.mock('@/lib/auth', () => ({
  getSession: () => f.auth.api.getSession({ headers: f.headers }),
  auth: {
    api: {
      updateOrganization: (input: unknown) => f.auth.api.updateOrganization(input),
    },
  },
}))
vi.mock('@tradinggoose/db', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => f.tables.member.filter((m) => m.organizationId === 'B' && m.userId === 'u'),
        }),
      }),
    }),
  },
  member: { organizationId: 'member.organizationId', userId: 'member.userId' },
  organization: { id: 'organization.id', logo: 'organization.logo' },
}))
vi.mock('@/lib/organization/admission', () => ({
  withOrganizationAdmission: (target: { organizationId: string }, run: (tx: unknown) => unknown) =>
    run({
      select: () => ({
        from: () => ({
          where: () => ({
            limit: () => f.tables.organization.filter((row) => row.id === target.organizationId),
          }),
        }),
      }),
    }),
}))
vi.mock('@/lib/billing/validation/seat-management', () => ({
  getOrganizationSeatAnalytics: vi.fn(),
  getOrganizationSeatInfo: vi.fn(),
}))
vi.mock('@/lib/workspaces/billing-owner', () => ({ assertOrganizationCanBeDeleted: vi.fn() }))
let node: HTMLDivElement
let root: Root
let cache: QueryClient
const close = vi.fn()
const created = vi.fn()
const input = (field: 'name' | 'slug') =>
  node.querySelector<HTMLInputElement>(`#team-profile-${field}`)!
const submit = () => [...node.querySelectorAll('button')].at(-1)!
async function change(field: 'name' | 'slug', value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
      input(field),
      value
    )
    input(field).dispatchEvent(new Event('input', { bubbles: true }))
  })
}
async function chooseLogo() {
  await act(async () => {
    const file = node.querySelector<HTMLInputElement>('input[type=file]')!
    Object.defineProperty(file, 'files', {
      configurable: true,
      value: [new File(['logo'], 'logo.png', { type: 'image/png' })],
    })
    file.dispatchEvent(new Event('change', { bubbles: true }))
  })
}
async function render(editing = false, locale: LocaleCode = 'en') {
  await act(async () => {
    root.render(
      <QueryClientProvider client={cache}>
        <NextIntlClientProvider locale={locale} messages={getPublicCopy(locale)}>
          <TeamProfile
            organization={editing ? f.tables.organization.find((org) => org.id === 'B') : undefined}
            suggestedName='Same name'
            onClose={close}
            onCreated={created}
          />
        </NextIntlClientProvider>
      </QueryClientProvider>
    )
  })
}
async function save(requestCount = 2) {
  await act(async () => {
    submit().click()
    if (requestCount)
      await vi.waitFor(() => {
        expect(f.requests).toHaveLength(requestCount)
        expect(f.requests.at(-1)?.status).toBeDefined()
      })
  })
}
beforeEach(async () => {
  vi.clearAllMocks()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal(
    'URL',
    class extends URL {
      static createObjectURL = vi.fn(() => 'blob:team-preview')
      static revokeObjectURL = vi.fn()
    }
  )
  f.upload.mockReset().mockResolvedValue(new Response())
  f.blobUpload.mockReset().mockImplementation(async () => {
    if (!(await f.upload()).ok) throw new Error('Upload failed')
  })
  f.provider = 's3'
  f.directUploadSupported = true
  f.presignStatus = 200
  f.authorization = 'mock-authorization'
  f.holdSave = null
  f.disconnectSave = false
  f.pendingSave = null
  f.tables = {
    user: [{ id: 'u', email: 'owner@example.test', name: 'Owner', emailVerified: true }],
    session: [],
    account: [],
    organization: [
      { id: 'A', name: 'Same name', slug: 'team-a', createdAt: new Date() },
      { id: 'B', name: 'Team B', slug: 'team-b', logo: '/team.png', createdAt: new Date() },
    ],
    member: ['A', 'B'].map((id) => ({
      id: `member-${id}`,
      organizationId: id,
      userId: 'u',
      role: 'owner',
      createdAt: new Date(),
    })),
    invitation: [],
  }
  f.auth = betterAuth({
    baseURL: 'http://localhost:3000',
    secret: 'mock-only-native-team-slug-test-secret',
    database: memoryAdapter(f.tables),
    plugins: [organization(), testUtils()],
  })
  const context = await f.auth.$context
  const session = await context.test.login({ userId: 'u' })
  f.headers = session.headers
  f.tables.session[0].activeOrganizationId = 'A'
  f.requests = []
  f.race = false
  f.checkResponse = null
  f.holdCheck = null
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url) === '/api/files/upload' && init?.method === 'DELETE') {
        f.cleanup(JSON.parse(init.body as string).clientUploadAuthorization)
        return new Response(null, { status: 204 })
      }
      if (String(url) === '/api/files/presigned?type=profile-pictures')
        return Response.json(
          {
            storageProvider: f.provider,
            directUploadSupported: f.directUploadSupported,
            presignedUrl: 'https://storage.example/logo',
            blobAccess: 'private',
            clientUploadAuthorization: f.authorization,
            uploadHeaders: f.provider === 'azure' ? { 'x-ms-blob-type': 'BlockBlob' } : {},
            fileInfo: { key: 'team-logo.png', path: '/uploaded-team.png' },
          },
          { status: f.presignStatus }
        )
      if (
        String(url) === 'https://storage.example/logo' ||
        String(url) === '/api/files/upload?type=profile-pictures'
      )
        return f.upload()
      const request = new NextRequest(new URL(String(url), 'http://localhost:3000'), {
        ...init,
        signal: init?.signal ?? undefined,
        headers: {
          ...Object.fromEntries(new Headers(init?.headers)),
          ...Object.fromEntries(f.headers),
        },
      })
      const path = new URL(request.url).pathname
      const entry: (typeof f.requests)[number] = {
        path,
        body: await request.clone().json(),
        authorization: request.headers.get('x-profile-upload'),
      }
      f.requests.push(entry)
      const checking = path.endsWith('/organization/check-slug')
      if (checking && f.holdCheck) await f.holdCheck
      const responseTask = (async () => {
        if (!checking && f.holdSave) await f.holdSave
        const response =
          checking && f.checkResponse
            ? f.checkResponse
            : path === '/api/organizations/B'
              ? await PUT(request, { params: Promise.resolve({ id: 'B' }) })
              : await f.auth.handler(request)
        entry.status = response.status
        entry.response = await response.clone().json()
        if (checking && response.ok && f.race) {
          f.tables.organization.push({
            id: 'race',
            name: 'Concurrent team',
            slug: entry.body.slug,
            createdAt: new Date(),
          })
        }
        return response
      })()
      if (!checking) {
        f.pendingSave = responseTask
        if (f.disconnectSave) throw new TypeError('Connection lost while the server keeps saving')
      }
      return responseTask
    })
  )
  cache = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  node = document.createElement('div')
  document.body.appendChild(node)
  root = createRoot(node)
})
afterEach(async () => {
  await act(async () => root.unmount())
  cache.clear()
  node.remove()
  vi.unstubAllGlobals()
})

it.each(['', 's3/', 'azure/', 'vercel/'])(
  'reopens the saved %slogo through the real Image loader',
  async (provider) => {
    const logo = `/api/files/serve/${provider}saved.png?context=profile-pictures`
    f.tables.organization.find((org) => org.id === 'B').logo = logo
    for (let opened = 0; opened < 2; opened++) {
      await render(true)
      expect(node.querySelector('img')).toHaveAttribute('src', logo)
      expect(node.querySelector('img')).not.toHaveAttribute('srcset')
      await act(async () => root.render(null))
    }
  }
)

it.each(
  ['local', 's3', 'azure', 'vercel'].flatMap((provider) =>
    (provider === 'azure' ? [false, true] : [provider === 's3']).flatMap((direct) =>
      [false, true].flatMap((editing) =>
        ['save', 'cancel', 'failure'].map((outcome) => ({ provider, direct, editing, outcome }))
      )
    )
  )
)(
  'A10 real logo upload keeps drafts isolated: $provider, direct=$direct, editing=$editing, $outcome',
  async ({ provider, direct, editing, outcome }) => {
    f.provider = provider
    f.directUploadSupported = direct
    const teams = structuredClone(f.tables.organization)
    const users = structuredClone(f.tables.user)
    let finish!: (response: Response) => void
    f.upload.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve
      })
    )
    await render(editing)
    expect(node).toHaveTextContent('Team logo')
    expect(node).not.toHaveTextContent('Profile Picture')
    expect(decodeURIComponent(node.querySelector('img')!.getAttribute('src')!)).toContain(
      editing ? '/team.png' : '/profile/avatar.png'
    )
    if (!editing) await change('slug', 'new-team')
    await chooseLogo()
    await vi.waitFor(() => expect(f.upload).toHaveBeenCalledOnce())
    if (provider === 'vercel') {
      expect(f.blobUpload).toHaveBeenCalledWith(
        'team-logo.png',
        expect.any(File),
        expect.objectContaining({
          access: 'private',
          handleUploadUrl: '/api/files/vercel/client-upload?type=profile-pictures',
          clientPayload: JSON.stringify({
            clientUploadAuthorization: 'mock-authorization',
            contentType: 'image/png',
            fileName: 'logo.png',
            fileSize: 4,
            pathname: 'team-logo.png',
          }),
        })
      )
    } else {
      expect(fetch).toHaveBeenLastCalledWith(
        direct ? 'https://storage.example/logo' : '/api/files/upload?type=profile-pictures',
        expect.objectContaining({
          method: direct ? 'PUT' : 'POST',
          body: expect.any(direct ? File : FormData),
          ...(provider === 'azure' && direct
            ? { headers: expect.objectContaining({ 'x-ms-blob-type': 'BlockBlob' }) }
            : {}),
        })
      )
    }
    expect(node.querySelector('[role=status]')).toHaveTextContent('Uploading logo…')
    expect(node.querySelector('img')).toHaveAttribute('src', 'blob:team-preview')
    expect(node.querySelector('button[aria-busy=true] svg')).toBeTruthy()
    expect(URL.revokeObjectURL).not.toHaveBeenCalled()
    expect(input('name')).not.toBeDisabled()
    expect(input('slug')).not.toBeDisabled()
    const cancel = [...node.querySelectorAll('button')].find((b) => b.textContent === 'Cancel')!
    expect(cancel).not.toBeDisabled()
    expect(submit()).toBeDisabled()
    await change('name', 'Edited while uploading')
    expect(f.requests).toEqual([])
    expect(f.tables.organization).toEqual(teams)
    if (outcome === 'cancel') {
      await act(async () => {
        cancel.click()
        root.render(null)
      })
      expect(close).toHaveBeenCalledOnce()
    }
    await act(async () =>
      finish(
        Response.json(
          { path: '/uploaded-team.png', clientUploadAuthorization: f.authorization },
          { status: outcome === 'failure' ? 500 : 200 }
        )
      )
    )
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:team-preview')
    expect(node.querySelector('button[aria-busy=true]')).toBeNull()
    if (outcome === 'save') {
      await save(editing ? 1 : 2)
      expect(f.requests.at(-1)?.authorization).toBe(f.authorization)
      expect(f.requests.at(-1)?.body).toMatchObject({
        logo: '/uploaded-team.png',
        name: 'Edited while uploading',
      })
      expect(
        f.tables.organization.find((team) => team.slug === (editing ? 'team-b' : 'new-team')).logo
      ).toBe('/uploaded-team.png')
    } else {
      if (outcome === 'cancel') {
        expect(f.cleanup).toHaveBeenCalledExactlyOnceWith('mock-authorization')
        await render(editing)
      } else {
        expect(node.querySelector('[role=alert]')).toHaveTextContent('Unable to upload team logo.')
        expect(input('name')).toHaveValue('Edited while uploading')
        expect(submit()).not.toBeDisabled()
      }
      expect(f.requests).toEqual([])
      expect(f.tables.organization).toEqual(teams)
    }
    expect(f.tables.user).toEqual(users)
  }
)

it('cleans superseded and canceled drafts, retaining the previous draft after a failed reupload', async () => {
  await render()
  await chooseLogo()
  f.authorization = 'second-upload'
  await chooseLogo()
  expect(f.cleanup).toHaveBeenCalledExactlyOnceWith('mock-authorization')
  f.upload.mockRejectedValueOnce(new Error('Upload failed'))
  await chooseLogo()
  expect(f.cleanup).toHaveBeenCalledOnce()
  await act(async () => root.render(null))
  expect(f.cleanup.mock.calls).toEqual([['mock-authorization'], ['second-upload']])
  expect(f.requests).toEqual([])
})

it.each(
  [false, true].flatMap((editing) => [false, true].map((disconnect) => ({ editing, disconnect })))
)(
  'unmount preserves a submitted logo while native saving continues: editing=$editing, disconnect=$disconnect',
  async ({ editing, disconnect }) => {
    await render(editing)
    if (!editing) await change('slug', 'new-team')
    await chooseLogo()
    let finish!: () => void
    f.holdSave = new Promise((resolve) => {
      finish = resolve
    })
    f.disconnectSave = disconnect
    await act(async () => {
      submit().click()
      await vi.waitFor(() => expect(f.pendingSave).not.toBeNull())
    })
    if (disconnect) expect(node.querySelector('[role=alert]')).toBeTruthy()
    await act(async () => root.render(null))
    expect(f.cleanup).not.toHaveBeenCalled()
    await act(async () => {
      finish()
      expect((await f.pendingSave)!.status).toBe(200)
    })
    expect(
      f.tables.organization.find((row) => row.slug === (editing ? 'team-b' : 'new-team')).logo
    ).toBe('/uploaded-team.png')
    expect(f.cleanup).not.toHaveBeenCalled()
  }
)

it.each([401, 500])(
  'presign rejection %s settles loading without another upload path',
  async (status) => {
    f.presignStatus = status
    await render()
    await chooseLogo()
    expect(fetch).toHaveBeenCalledOnce()
    expect(f.upload).not.toHaveBeenCalled()
    expect(f.blobUpload).not.toHaveBeenCalled()
    expect(node.querySelector('button[aria-busy=true]')).toBeNull()
    expect(node.querySelector('[role=alert]')).toHaveTextContent('Unable to upload team logo.')
    expect(input('name')).not.toBeDisabled()
    expect(f.requests).toEqual([])
  }
)

it.each(['', 'UPPER', 'two words', 'invalid/slug'])(
  'S1 empty/invalid slug %j cannot check or save',
  async (slug) => {
    await render()
    expect(input('name').required).toBe(true)
    expect(input('slug').required).toBe(true)
    await change('slug', slug)
    if (!slug) expect(submit().disabled).toBe(true)
    else {
      await save(0)
      expect(node.querySelector('[role=alert]')?.textContent).toContain('lowercase')
    }
    expect(f.requests).toEqual([])
    expect(close).not.toHaveBeenCalled()
  }
)
it('S1 requires a display name without rewriting the slug', async () => {
  await render()
  await change('slug', 'entered-slug')
  await change('name', '  ')
  expect(submit().disabled).toBe(true)
  expect(input('slug').value).toBe('entered-slug')
  expect(f.requests).toEqual([])
})
it.each(['Same name', '交易团队🔥'])(
  'S2 native check/create stores entered slug independently of display name %s',
  async (name) => {
    await render()
    await change('name', ` ${name} `)
    await change('slug', ' chosen_slug-2 ')
    await save()
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce())
    expect(f.requests.map(({ path }) => path)).toEqual([
      '/api/auth/organization/check-slug',
      '/api/auth/organization/create',
    ])
    expect(f.requests[0]).toMatchObject({
      body: { slug: 'chosen_slug-2' },
      response: { status: true },
    })
    expect(f.requests[1].body).toMatchObject({
      name,
      slug: 'chosen_slug-2',
      keepCurrentActiveOrganization: true,
    })
    const team = f.tables.organization.find((org) => org.slug === 'chosen_slug-2')!
    expect(created).toHaveBeenCalledExactlyOnceWith(team.id)
    expect(f.tables.session[0].activeOrganizationId).toBe('A')
  }
)
it('S3 unchanged trimmed edit slug skips availability while a name-only edit preserves it', async () => {
  await render(true)
  await change('name', 'Renamed B')
  expect(input('slug').value).toBe('team-b')
  await change('slug', ' team-b ')
  await save(1)
  await vi.waitFor(() => expect(close).toHaveBeenCalledOnce())
  expect(f.requests).toHaveLength(1)
  expect(f.requests[0]).toMatchObject({
    path: '/api/organizations/B',
    status: 200,
    body: { name: 'Renamed B', slug: 'team-b', logo: '/team.png' },
  })
  expect(f.tables.organization.find((org) => org.id === 'B')).toMatchObject({
    name: 'Renamed B',
    slug: 'team-b',
  })
})
it.each(['owner', 'admin'])(
  'S4 %s changes selected team slug through native update and refreshes its ID-scoped queries',
  async (role) => {
    f.tables.member.find((m) => m.organizationId === 'B').role = role
    const membership = structuredClone(f.tables.member)
    const invalidate = vi.spyOn(cache, 'invalidateQueries')
    await render(true)
    await change('slug', ' new-team-b ')
    await save()
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce())
    expect(f.requests.map(({ path }) => path)).toEqual([
      '/api/auth/organization/check-slug',
      '/api/organizations/B',
    ])
    expect(f.requests[0].body.slug).toBe('new-team-b')
    expect(f.requests[1].body.slug).toBe('new-team-b')
    expect(f.tables.organization.find((org) => org.id === 'B')).toMatchObject({
      id: 'B',
      slug: 'new-team-b',
    })
    expect(f.tables.organization.some((org) => org.slug === 'team-b')).toBe(false)
    expect(f.tables.organization.find((org) => org.id === 'A').slug).toBe('team-a')
    expect(f.tables.member).toEqual(membership)
    expect(f.tables.session[0].activeOrganizationId).toBe('A')
    expect(invalidate).toHaveBeenCalledWith({ queryKey: organizationKeys.detail('B') })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: organizationKeys.lists() })
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: organizationKeys.detail('A') })
  }
)
it('S4 ordinary members cannot update a team profile', async () => {
  f.tables.member.find((m) => m.organizationId === 'B').role = 'member'
  await render(true)
  await change('slug', 'not-authorized')
  await save()
  await vi.waitFor(() =>
    expect(node.querySelector('[role=alert]')?.textContent).toContain('Admin access required')
  )
  expect(f.requests.at(-1)?.status).toBe(403)
  expect(f.tables.organization.find((org) => org.id === 'B').slug).toBe('team-b')
  expect(close).not.toHaveBeenCalled()
})
it.each([false, true])(
  'S5 native final collision after successful check retains every draft (editing=%s)',
  async (editing) => {
    f.race = true
    await render(editing)
    await change('name', 'Uncommitted name')
    await change('slug', ' race-slug ')
    await save()
    await vi.waitFor(() =>
      expect(node.querySelector('[role=alert]')?.textContent).toBe(
        'This team slug is already taken.'
      )
    )
    expect(f.requests[0].response).toEqual({ status: true })
    expect(f.requests.at(-1)).toMatchObject({
      status: 400,
      response: {
        code: editing ? 'ORGANIZATION_SLUG_ALREADY_TAKEN' : 'ORGANIZATION_ALREADY_EXISTS',
      },
    })
    expect(input('name').value).toBe('Uncommitted name')
    expect(input('slug').value).toBe(' race-slug ')
    expect(f.tables.organization.find((org) => org.id === 'B')).toMatchObject({
      name: 'Team B',
      slug: 'team-b',
      logo: '/team.png',
    })
    expect(close).not.toHaveBeenCalled()
    expect(created).not.toHaveBeenCalled()
    expect(f.requests).toHaveLength(2)
  }
)
it.each([
  ['en', 'Team display name', 'Team slug', 'This team slug is already taken.'],
  ['es', 'Nombre visible del equipo', 'Slug del equipo', 'Este slug de equipo ya está en uso.'],
  ['zh', '团队显示名称', '团队标识', '此团队标识已被使用。'],
] as const)(
  'S6 localized native taken check in %s retains draft without saving',
  async (locale, nameLabel, slugLabel, message) => {
    await render(false, locale)
    expect(node.querySelector('label[for=team-profile-name]')?.textContent).toBe(nameLabel)
    expect(node.querySelector('label[for=team-profile-slug]')?.textContent).toBe(slugLabel)
    await change('slug', ' team-a ')
    await save(1)
    await vi.waitFor(() => expect(node.querySelector('[role=alert]')?.textContent).toBe(message))
    expect(f.requests).toHaveLength(1)
    expect(f.requests[0].response.code).toBe('ORGANIZATION_SLUG_ALREADY_TAKEN')
    expect(input('slug').value).toBe(' team-a ')
    expect(close).not.toHaveBeenCalled()
  }
)
it.each(['error', 'not-confirmed'])(
  'S7 availability %s cannot save and preserves draft',
  async (mode) => {
    f.checkResponse =
      mode === 'error'
        ? Response.json({ message: 'Native check refused', code: 'FORBIDDEN' }, { status: 403 })
        : Response.json({ status: false })
    await render()
    await change('slug', 'entered-slug')
    await save(1)
    await vi.waitFor(() =>
      expect(node.querySelector('[role=alert]')?.textContent).toBe(
        mode === 'error' ? 'Native check refused' : 'Unable to check team slug availability.'
      )
    )
    expect(f.requests).toHaveLength(1)
    expect(input('slug').value).toBe('entered-slug')
    expect(submit().disabled).toBe(false)
    expect(close).not.toHaveBeenCalled()
  }
)
it('S8 availability checking participates in the existing pending save state', async () => {
  let release!: () => void
  f.holdCheck = new Promise<void>((resolve) => {
    release = resolve
  })
  await render()
  await change('slug', 'pending-team')
  await act(async () => submit().click())
  await vi.waitFor(() => expect(f.requests).toHaveLength(1))
  expect(input('name').disabled).toBe(true)
  expect(input('slug').disabled).toBe(true)
  expect([...node.querySelectorAll('button')].every((button) => button.disabled)).toBe(true)
  expect(submit().textContent).toBe('Saving…')
  expect(close).not.toHaveBeenCalled()
  await act(async () => {
    release()
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce())
  })
  expect(f.requests).toHaveLength(2)
})
