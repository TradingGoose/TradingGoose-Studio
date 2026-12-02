/** @vitest-environment jsdom */

import type React from 'react'
import { act } from 'react'
import { NextIntlClientProvider } from 'next-intl'
import { createRoot, type Root } from 'react-dom/client'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UserProfile } from '@/lib/auth/profile'
import { QueryProvider } from '@/app/query-provider'
import { getClientMessages, getPublicCopy } from '@/i18n/public-copy'
import type { LocaleCode } from '@/i18n/utils'
import { formatTemplate } from '@/i18n/utils'
import { ProfileSettings } from '../profile/profile-settings'
import { AccountSettings } from './account-settings'

const mockUseSession = vi.fn()
const mockRefetch = vi.fn()
const navigation = vi.hoisted(() => ({
  params: vi.fn<() => { username?: string }>(),
  refresh: vi.fn(),
}))
const auth = vi.hoisted(() => ({
  isUsernameAvailable: vi.fn(),
  updateUser: vi.fn(),
  getSession: vi.fn(),
  emailOtp: { sendVerificationOtp: vi.fn() },
  push: vi.fn(),
}))
vi.mock('@/i18n/navigation', () => ({
  Link: 'a',
  useRouter: () => ({ replace: vi.fn(), push: auth.push, refresh: navigation.refresh }),
}))
vi.mock('next/navigation', async (original) => ({
  ...(await original<typeof import('next/navigation')>()),
  useParams: navigation.params,
}))
const generalState = {
  isLoading: false,
  telemetryEnabled: false,
  telemetryUserId: 'user-1' as string | null,
  pendingTelemetryUserIds: [] as string[],
}
const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean
}
const previousActEnvironment = reactActEnvironment.IS_REACT_ACT_ENVIRONMENT
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
vi.mock('@vercel/blob/client', () => ({
  upload: vi.fn(),
}))
vi.mock('@/components/icons/icons', () => ({
  AgentIcon: (props: React.SVGProps<SVGSVGElement>) => <svg {...props} />,
}))
vi.mock('@/components/ui/tooltip', () => ({
  TooltipProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({
    children,
    render,
  }: {
    children?: React.ReactNode
    render?: React.ReactNode
  }) => <>{render ?? children}</>,
  TooltipContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))
vi.mock('@/lib/auth-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth-client')>()),
  client: auth,
  useSession: () => mockUseSession(),
}))
vi.mock('@/stores/settings/general/store', () => ({
  useGeneralStore: (selector: (state: typeof generalState) => unknown) => selector(generalState),
}))

function renderSettings(
  root: Root,
  locale: LocaleCode,
  Component: React.ComponentType = AccountSettings
) {
  root.render(
    <NextIntlClientProvider locale={locale} messages={getClientMessages(locale, 'workspace')}>
      <QueryProvider>
        <Component />
      </QueryProvider>
    </NextIntlClientProvider>
  )
}
function findButtonByText(container: HTMLElement, text: string) {
  const button = Array.from(container.querySelectorAll('button')).find((candidate) =>
    candidate.textContent?.includes(text)
  )
  if (!(button instanceof HTMLButtonElement)) {
    throw new Error(`Expected button with text "${text}"`)
  }
  return button
}
async function click(element: HTMLElement) {
  element.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
  element.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
  element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  await flush()
}

function createSizedFile(name: string, type: string, size: number) {
  const file = new File(['avatar'], name, { type })
  Object.defineProperty(file, 'size', {
    configurable: true,
    value: size,
  })
  return file
}
function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  setter?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
  input.dispatchEvent(new Event('change', { bubbles: true }))
}
describe('AccountSettings localization', () => {
  let container: HTMLDivElement
  let root: Root
  let storedProfile: UserProfile
  beforeEach(() => {
    document.documentElement.dataset.telemetryDisabled = '0'
    generalState.telemetryEnabled = false
    generalState.telemetryUserId = 'user-1'
    reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true
    vi.clearAllMocks()
    navigation.params.mockReturnValue({})
    mockUseSession.mockReturnValue({
      refetch: mockRefetch,
      data: {
        user: {
          id: 'user-1',
          username: 'ada',
          name: 'Ada Lovelace',
          email: 'ada@example.com',
          image: null,
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      },
    })

    storedProfile = {
      about: 'First line',
      profileLinks: ['https://one.example', 'https://two.example'],
    }
    vi.mocked(global.fetch).mockImplementation(async (input, init) => {
      const url = String(input)
      if (url === '/api/users/me/profile' && !init?.method) {
        return {
          ok: true,
          json: async () => ({
            user: {
              name: 'Ada Lovelace',
              email: 'ada@example.com',
              image: null,
              profile: storedProfile,
              updatedAt: '2026-01-01T00:00:00.000Z',
            },
          }),
        } as Response
      }
      if (url === '/api/auth/forget-password') {
        return {
          ok: true,
          json: async () => ({}),
        } as Response
      }
      return {
        ok: true,
        json: async () => ({}),
      } as Response
    })
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    container.remove()
    delete document.documentElement.dataset.telemetryDisabled
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })
  afterAll(() => {
    reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
  })
  it('renders translated account labels and telemetry copy in es', async () => {
    const copy = getPublicCopy('es').workspace.settingsModal.account
    await act(async () => {
      renderSettings(root, 'es')
      await flush()
    })
    expect(container.querySelector('input[type="file"]')).toBeNull()
    expect(container.querySelector('label[for="displayName"]')).toBeNull()
    expect(container.textContent).toContain(copy.passwordReset)
    expect(container.textContent).toContain(copy.telemetry.label)
    expect(container.textContent).toContain(copy.telemetry.tooltipBody)
    expect(container.textContent).toContain(copy.telemetry.body)
  })

  function loadAvatarImages() {
    vi.stubGlobal('Image', function MockImage() {
      const image = document.createElement('img')
      queueMicrotask(() => image.dispatchEvent(new Event('load')))
      return image
    })
  }

  it('loads the saved authenticated avatar on each opening through the house Avatar', async () => {
    loadAvatarImages()
    const image = '/api/files/serve/profile-pictures/user-1/saved.png?context=general'
    vi.mocked(fetch).mockImplementation(async () =>
      Response.json({ user: { name: 'Ada', image, updatedAt: '2026-01-01' } })
    )
    for (let opened = 0; opened < 2; opened++) {
      await act(async () => {
        renderSettings(root, 'en', ProfileSettings)
        await flush()
      })
      expect(container.querySelector('img')!.getAttribute('src')).toContain(`${image}&v=`)
      expect(container.querySelector('img')).not.toHaveAttribute('srcset')
      await act(async () => root.render(null))
    }
  })

  it.each(['picker', 'drop', 'failed-save', 'disconnected-save'])(
    'keeps the profile preview and controls usable through %s',
    async (method) => {
      loadAvatarImages()
      vi.stubGlobal(
        'URL',
        class extends URL {
          static createObjectURL = vi.fn(() => 'blob:account-preview')
          static revokeObjectURL = vi.fn()
        }
      )
      const copy = getPublicCopy('en').workspace.settingsModal.profile
      await act(async () => {
        renderSettings(root, 'en', ProfileSettings)
        await flush()
      })
      const previousImage = container.querySelector('img')!.getAttribute('src')
      let finish!: (response: Response) => void
      vi.mocked(fetch)
        .mockResolvedValueOnce(
          Response.json({
            storageProvider: 's3',
            clientUploadAuthorization: 'account-upload',
            directUploadSupported: true,
            presignedUrl: 'https://storage.example/avatar',
            fileInfo: {
              path: '/api/files/serve/s3/profile-pictures%2Fuser-1%2Favatar.png?context=general',
            },
          })
        )
        .mockReturnValueOnce(
          new Promise((resolve) => {
            finish = resolve
          })
        )
        .mockImplementationOnce(async () => {
          if (method === 'disconnected-save') throw new TypeError('Connection lost')
          return new Response(null, { status: method === 'failed-save' ? 500 : 200 })
        })
      const file = container.querySelector<HTMLInputElement>('input[type=file]')!
      await act(async () => {
        Object.defineProperty(file, 'files', {
          value: [new File(['avatar'], 'avatar.png', { type: 'image/png' })],
        })
        if (method !== 'drop') file.dispatchEvent(new Event('change', { bubbles: true }))
        else {
          const event = new Event('drop', { bubbles: true })
          Object.defineProperty(event, 'dataTransfer', { value: { files: file.files } })
          container.querySelector('button[aria-label="Profile Picture"]')!.dispatchEvent(event)
        }
        await flush()
      })
      expect(file).toBeDisabled()
      expect(container.querySelector('img')).toHaveAttribute('src', 'blob:account-preview')
      expect(container.querySelector('svg.animate-spin')).toBeTruthy()
      expect(URL.revokeObjectURL).not.toHaveBeenCalled()
      await act(async () => click(findButtonByText(container, copy.editName)))
      expect(container.querySelector('#displayName')).not.toBeDisabled()
      await act(async () => {
        finish(new Response())
        await flush()
      })
      expect(fetch).toHaveBeenCalledWith(
        '/api/users/me/profile',
        expect.objectContaining({
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', 'x-profile-upload': 'account-upload' },
          body: JSON.stringify({
            image: '/api/files/serve/s3/profile-pictures%2Fuser-1%2Favatar.png?context=general',
          }),
        })
      )
      if (method === 'failed-save' || method === 'disconnected-save') {
        expect(container.querySelector('img')).toHaveAttribute('src', previousImage)
        expect(container).toHaveTextContent(
          method === 'failed-save' ? copy.status.profilePictureUpdateError : 'Connection lost'
        )
      } else
        expect(container.querySelector('img')?.getAttribute('src')).toContain(
          '/api/files/serve/s3/profile-pictures%2Fuser-1%2Favatar.png?context=general'
        )
      expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:account-preview')
      expect(file).not.toBeDisabled()
      await act(async () => root.render(null))
      expect(fetch).not.toHaveBeenCalledWith(
        '/api/files/upload',
        expect.objectContaining({ method: 'DELETE' })
      )
    }
  )

  it('forces the telemetry switch off when disabled by the deployment', async () => {
    document.documentElement.dataset.telemetryDisabled = '1'
    generalState.telemetryEnabled = true
    await act(async () => renderSettings(root, 'en'))
    const telemetrySwitch = container.querySelector<HTMLButtonElement>('#telemetry')!

    expect(telemetrySwitch).toBeDisabled()
    expect(telemetrySwitch).toHaveAttribute('aria-checked', 'false')
  })

  it('disables the telemetry switch until this account’s preference loads', async () => {
    generalState.telemetryUserId = null
    await act(async () => renderSettings(root, 'en'))
    expect(container.querySelector('#telemetry')).toBeDisabled()
  })

  it('selects the username for editing and cancels with the cancel button, Escape or blur', async () => {
    const copy = getPublicCopy('en').workspace.settingsModal.account.username
    await act(async () => renderSettings(root, 'en'))
    expect(container.querySelector('#username')).toBeNull()
    for (const action of ['cancel', 'escape', 'blur'] as const) {
      await act(async () => click(findButtonByText(container, copy.edit)))
      const input = container.querySelector<HTMLInputElement>('#username')!
      expect(input).toHaveFocus()
      expect([input.selectionStart, input.selectionEnd]).toEqual([0, 3])
      await act(async () => setInputValue(input, 'discard'))
      await act(async () => {
        if (action === 'cancel') await click(findButtonByText(container, copy.cancel))
        if (action === 'escape') {
          const dialogKeyDown = vi.fn()
          document.addEventListener('keydown', dialogKeyDown)
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
          document.removeEventListener('keydown', dialogKeyDown)
          expect(dialogKeyDown).not.toHaveBeenCalled()
        }
        if (action === 'blur') input.blur()
      })
      expect(container.querySelector('#username')).toBeNull()
      expect(container.textContent).toContain('ada')
    }
    expect(auth.isUsernameAvailable).not.toHaveBeenCalled()
    expect(auth.updateUser).not.toHaveBeenCalled()
    expect(mockRefetch).not.toHaveBeenCalled()
  })

  it('skips a normalized unchanged username and handles native availability and update errors', async () => {
    const copy = getPublicCopy('en').workspace.settingsModal.account.username
    await act(async () => renderSettings(root, 'en'))
    await act(async () => click(findButtonByText(container, copy.edit)))
    let input = container.querySelector<HTMLInputElement>('#username')!
    await act(async () => setInputValue(input, '  ADA  '))
    await act(async () => input.form!.requestSubmit())
    expect(container.querySelector('#username')).toBeNull()
    expect(auth.isUsernameAvailable).not.toHaveBeenCalled()

    await act(async () => click(findButtonByText(container, copy.edit)))
    input = container.querySelector<HTMLInputElement>('#username')!
    auth.isUsernameAvailable.mockResolvedValueOnce({ data: { available: false } })
    await act(async () => setInputValue(input, 'TAKEN'))
    await act(async () => input.form!.requestSubmit())
    expect(auth.updateUser).not.toHaveBeenCalled()
    expect(container.querySelector('#username-error')).toHaveTextContent(copy.taken)

    auth.isUsernameAvailable.mockResolvedValueOnce({ error: { message: 'Invalid username' } })
    await act(async () => input.form!.requestSubmit())
    expect(input).toHaveAccessibleDescription('Invalid username')

    auth.isUsernameAvailable.mockResolvedValue({ data: { available: true } })
    auth.updateUser.mockResolvedValueOnce({ error: { code: 'USERNAME_IS_ALREADY_TAKEN' } })
    await act(async () => setInputValue(input, 'Claimed'))
    await act(async () => click(findButtonByText(container, copy.save)))
    expect(input).toHaveAccessibleDescription(copy.taken)
    expect(mockRefetch).not.toHaveBeenCalled()

    let finish!: () => void
    auth.updateUser.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve({})
      })
    )
    await act(async () => setInputValue(input, ' AdaTwo '))
    await act(async () => click(findButtonByText(container, copy.save)))
    expect(input).toBeDisabled()
    expect(findButtonByText(container, copy.save)).toBeDisabled()
    expect(findButtonByText(container, copy.cancel)).toBeDisabled()
    expect(auth.isUsernameAvailable).toHaveBeenLastCalledWith({ username: 'AdaTwo' })
    expect(auth.updateUser).toHaveBeenLastCalledWith({ username: 'AdaTwo' })
    await act(async () => finish())
    expect(mockRefetch).toHaveBeenCalledOnce()
    expect(container.querySelector('#username')).toBeNull()
    expect(container.textContent).not.toContain('Ada Lovelace')
  })

  it('shows independent localized email link status and sends only the account ID', async () => {
    const copy = getPublicCopy('es').workspace.settingsModal.account
    await act(async () => renderSettings(root, 'es'))
    const group = container.querySelector<HTMLElement>(
      `[role="group"][aria-label="${copy.emailAddress}"]`
    )!
    const button = findButtonByText(group, copy.sendLink)
    expect(group).toHaveTextContent('ada@example.com')
    expect(group).toHaveTextContent('15 minutos')
    expect(group.querySelector('input')).toBeNull()
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 403 }))
    await act(async () => click(button))
    expect(group.querySelector('[role="status"]')).toHaveTextContent(copy.status.emailResetFailed)
    let finish!: () => void
    vi.mocked(fetch).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve(new Response(null, { status: 204 }))
      })
    )
    await act(async () => click(button))
    expect(button).toBeDisabled()
    expect(button).toHaveTextContent(copy.sending)
    expect(group.querySelector('[role="status"]')).toBeNull()
    expect(fetch).toHaveBeenLastCalledWith('/api/auth/request-email-change-link', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId: 'user-1' }),
    })
    await act(async () => finish())
    expect(group.querySelector('[role="status"]')).toHaveTextContent(copy.status.emailResetSent)
    expect(container.textContent).not.toContain(copy.status.passwordResetSent)
    expect(mockRefetch).not.toHaveBeenCalled()
  })

  it('offers signup verification for the matched current mailbox, then opens the existing verification screen', async () => {
    const copy = getPublicCopy('es').workspace.settingsModal.account
    const email = 'ada@example.com'
    await act(async () => renderSettings(root, 'es'))
    vi.mocked(fetch).mockResolvedValueOnce(
      Response.json({ code: 'EMAIL_NOT_VERIFIED', email }, { status: 412 })
    )
    const group = container.querySelector<HTMLElement>(
      `[role="group"][aria-label="${copy.emailAddress}"]`
    )!
    await act(async () => click(findButtonByText(group, copy.sendLink)))
    expect(container).toHaveTextContent(formatTemplate(copy.verifyCurrentEmail, { email }))
    expect(container).not.toHaveTextContent(copy.status.emailResetSent)
    expect(auth.emailOtp.sendVerificationOtp).not.toHaveBeenCalled()
    const verify = findButtonByText(container, copy.verifyEmailButton)

    auth.getSession.mockResolvedValueOnce({ data: { user: { id: 'other', email } } })
    await act(async () => click(verify))
    expect(container).toHaveTextContent(copy.status.verificationSendFailed)
    expect(auth.emailOtp.sendVerificationOtp).not.toHaveBeenCalled()
    expect(auth.push).not.toHaveBeenCalled()
    auth.getSession.mockResolvedValue({ data: { user: { id: 'user-1', email } } })
    auth.emailOtp.sendVerificationOtp.mockResolvedValueOnce({})
    await act(async () => click(verify))
    expect(auth.emailOtp.sendVerificationOtp).toHaveBeenCalledExactlyOnceWith({
      email,
      type: 'email-verification',
    })
    expect(sessionStorage.setItem).toHaveBeenCalledWith('verificationEmail', email)
    expect(auth.push).toHaveBeenCalledExactlyOnceWith('/verify')
  })

  it('localizes display name and profile image validation in zh', async () => {
    navigation.params.mockReturnValue({ username: 'Ada' })
    const copy = getPublicCopy('zh').workspace.settingsModal.profile
    await act(async () => {
      renderSettings(root, 'zh', ProfileSettings)
      await flush()
    })
    await act(async () => {
      await click(findButtonByText(container, copy.editName))
    })
    const displayNameInput = container.querySelector('#displayName')
    if (!(displayNameInput instanceof HTMLInputElement)) {
      throw new Error('Expected editable display name input to render')
    }
    expect(displayNameInput).toHaveAccessibleName(copy.displayName)

    await act(async () => {
      setInputValue(displayNameInput, '   ')
      await flush()
    })
    await act(async () => {
      await click(findButtonByText(container, copy.saveName))
    })
    expect(container.textContent).toContain(copy.status.nameRequiredValidation)
    await act(async () => setInputValue(displayNameInput, '  Blue Goose  '))
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 500 }))
    await act(async () => click(findButtonByText(container, copy.saveName)))
    expect(container).toHaveTextContent(copy.status.failedUpdateName)
    expect(displayNameInput).toHaveValue('  Blue Goose  ')
    expect(navigation.refresh).not.toHaveBeenCalled()
    await act(async () => click(findButtonByText(container, copy.saveName)))
    expect(fetch).toHaveBeenLastCalledWith('/api/users/me/profile', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Blue Goose' }),
    })
    expect(container).toHaveTextContent('Blue Goose')
    const fileInput = container.querySelector('input[type="file"]')
    if (!(fileInput instanceof HTMLInputElement)) {
      throw new Error('Expected profile picture input to render')
    }
    const oversizedFile = createSizedFile('avatar.png', 'image/png', 6 * 1024 * 1024)

    await act(async () => {
      Object.defineProperty(fileInput, 'files', {
        configurable: true,
        value: [oversizedFile],
      })
      fileInput.dispatchEvent(new Event('change', { bubbles: true }))
      await flush()
    })
    expect(container.textContent).toContain(
      formatTemplate(copy.status.profilePictureFileTooLarge, { name: oversizedFile.name })
    )
    expect(container.querySelector('label[for="username"]')).toBeNull()
    expect(container.querySelector('#telemetry')).toBeNull()
    expect(navigation.refresh).toHaveBeenCalledTimes(1)
    expect(mockRefetch).not.toHaveBeenCalled()
    expect(auth.getSession).not.toHaveBeenCalled()
  })

  it('localizes the password reset result in zh', async () => {
    const copy = getPublicCopy('zh').workspace.settingsModal.account
    await act(async () => renderSettings(root, 'zh'))
    await act(async () => {
      const group = container.querySelector<HTMLElement>(
        `[role="group"][aria-label="${copy.passwordReset}"]`
      )!
      await click(findButtonByText(group, copy.sendLink))
    })
    expect(container.textContent).toContain(copy.status.passwordResetSent)
  })
  it.each(['s3', 'vercel', 'local', 'azure'])(
    'persists the returned %s path after upload',
    async (provider) => {
      const ownPage = provider === 'local' || provider === 'vercel'
      navigation.params.mockReturnValue(ownPage ? { username: 'Ada' } : { username: 'elsewhere' })
      const { upload } = await import('@vercel/blob/client')
      const path = `/api/files/serve/${provider === 'local' ? '' : `${provider}/`}profile-pictures%2Fuser-1%2Ffile.png?version=1&context=general`
      const key = 'profile-pictures/user-1/file.png'
      const put = 'https://s3.example/signed-put'
      vi.stubGlobal(
        'URL',
        class extends URL {
          static createObjectURL() {
            return 'blob:preview'
          }
          static revokeObjectURL() {}
        }
      )
      const onUpdate = vi.fn()
      window.addEventListener('user-avatar-updated', onUpdate, { once: true })
      try {
        await act(async () => renderSettings(root, 'en', ProfileSettings))
        vi.mocked(fetch).mockResolvedValueOnce(
          Response.json({
            storageProvider: provider,
            directUploadSupported: provider === 's3',
            presignedUrl: provider === 's3' ? put : '',
            fileInfo: { key, path },
            clientUploadAuthorization: 'signed-for-path',
          })
        )
        if (provider === 's3') vi.mocked(fetch).mockResolvedValueOnce(new Response(null))
        if (provider === 'local' || provider === 'azure') {
          vi.mocked(fetch).mockResolvedValueOnce(
            Response.json({
              path,
              url: 'https://temporary.example/download',
              clientUploadAuthorization: 'multipart-receipt',
            })
          )
        }
        const file = new File(['photo'], 'avatar.png', { type: 'image/png' })
        const input = container.querySelector<HTMLInputElement>('input[type="file"]')!
        Object.defineProperty(input, 'files', { value: [file], configurable: true })
        await act(async () => {
          input.dispatchEvent(new Event('change', { bubbles: true }))
          await flush()
        })
        expect(fetch).toHaveBeenCalledWith(
          '/api/files/presigned?type=profile-pictures',
          expect.anything()
        )
        if (provider === 'vercel') {
          expect(upload).toHaveBeenCalledWith(
            key,
            file,
            expect.objectContaining({
              handleUploadUrl: '/api/files/vercel/client-upload?type=profile-pictures',
              clientPayload: expect.stringContaining('signed-for-path'),
            })
          )
        } else if (provider === 's3') {
          expect(fetch).toHaveBeenCalledWith(
            put,
            expect.objectContaining({ method: 'PUT', body: file })
          )
        } else {
          expect(fetch).toHaveBeenCalledWith(
            '/api/files/upload?type=profile-pictures',
            expect.objectContaining({ body: expect.any(FormData) })
          )
        }
        expect(fetch).toHaveBeenCalledWith(
          '/api/users/me/profile',
          expect.objectContaining({
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              'x-profile-upload':
                provider === 'local' || provider === 'azure'
                  ? 'multipart-receipt'
                  : 'signed-for-path',
            },
            body: JSON.stringify({ image: path }),
          })
        )
        expect(localStorage.setItem).toHaveBeenCalledWith('user-avatar-url-user-1', path)
        expect(onUpdate.mock.calls[0][0].detail.url).toBe(path)
        expect(navigation.refresh).toHaveBeenCalledTimes(ownPage ? 1 : 0)
        expect(mockRefetch).not.toHaveBeenCalled()
        expect(auth.getSession).not.toHaveBeenCalled()
      } finally {
        vi.unstubAllGlobals()
        window.removeEventListener('user-avatar-updated', onUpdate)
      }
    }
  )

  it('keeps the current picture on a failed removal and refreshes after clearing it', async () => {
    loadAvatarImages()
    const sources = vi.spyOn(HTMLImageElement.prototype, 'src', 'set')
    navigation.params.mockReturnValue({ username: 'Ada' })
    const copy = getPublicCopy('en').workspace.settingsModal.profile
    const image = '/api/files/serve/profile-pictures/user-1/old.png'
    vi.mocked(fetch).mockResolvedValueOnce(
      Response.json({
        user: { name: 'Ada', image, profile: storedProfile, updatedAt: '2026-01-01' },
      })
    )
    await act(async () => renderSettings(root, 'en', ProfileSettings))
    const remove = findButtonByText(container, 'Remove profile picture')
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 500 }))
    await act(async () => click(remove))
    expect(container).toHaveTextContent(copy.status.profilePictureRemoveError)
    expect(remove).toBeVisible()
    expect(localStorage.setItem).toHaveBeenLastCalledWith('user-name-user-1', 'Ada')
    expect(navigation.refresh).not.toHaveBeenCalled()
    expect(sources).toHaveBeenCalledWith(expect.stringContaining(image))
    sources.mockClear()
    await act(async () => click(remove))
    expect(sources).not.toHaveBeenCalledWith(expect.stringContaining(image))
    expect(container.querySelector('img')).toHaveAttribute('src', '/profile/avatar.png')
    expect(fetch).toHaveBeenLastCalledWith(
      '/api/users/me/profile',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ image: null }),
      })
    )
    expect(remove).not.toBeInTheDocument()
    expect(container).not.toHaveTextContent(copy.status.profilePictureRemoveError)
    expect(localStorage.setItem).toHaveBeenCalledWith('user-avatar-url-user-1', '')
    expect(navigation.refresh).toHaveBeenCalledTimes(1)
    expect(mockRefetch).not.toHaveBeenCalled()
    expect(auth.getSession).not.toHaveBeenCalled()
  })

  it('retains a failed draft and refreshes the open owner profile once the native save succeeds', async () => {
    navigation.params.mockReturnValue({ username: 'Ada' })
    const copy = getPublicCopy('en').workspace.settingsModal.profile
    await act(async () => renderSettings(root, 'en', ProfileSettings))
    const about = container.querySelector('textarea')!
    const inputs = () =>
      Array.from(container.querySelectorAll<HTMLInputElement>('input[inputmode="url"]'))
    expect(about).toHaveValue('First line')
    expect(inputs().map((input) => input.value)).toEqual([
      'https://one.example',
      'https://two.example',
    ])
    await act(async () => click(findButtonByText(container, copy.addLink)))
    expect(inputs()[2]).toHaveFocus()
    await act(async () => setInputValue(inputs()[2], 'ftp://three.example'))
    const form = about.form!
    await act(async () => form.requestSubmit())
    expect(inputs()[2]).toHaveFocus()
    expect(inputs()[2]).toHaveAccessibleDescription(copy.invalidLink)
    expect(auth.updateUser).not.toHaveBeenCalled()
    expect(navigation.refresh).not.toHaveBeenCalled()
    await act(async () => setInputValue(inputs()[2], ' https://one.example '))
    await act(async () =>
      click(container.querySelector<HTMLButtonElement>('[aria-label="Remove link 2"]')!)
    )
    auth.updateUser.mockResolvedValueOnce({ error: { message: 'Write failed' } })
    await act(async () => form.requestSubmit())
    expect(container).toHaveTextContent(copy.status.saveError)
    expect(inputs()[1]).toHaveValue(' https://one.example ')
    expect(navigation.refresh).not.toHaveBeenCalled()
    let finish!: () => void
    auth.updateUser.mockImplementationOnce(
      ({ profile }) =>
        new Promise((resolve) => {
          finish = () => {
            storedProfile = profile
            resolve({ error: null })
          }
        })
    )
    await act(async () => form.requestSubmit())
    expect(inputs()[1]).toBeDisabled()
    expect(navigation.refresh).not.toHaveBeenCalled()
    expect(auth.updateUser).toHaveBeenLastCalledWith({
      profile: {
        about: 'First line',
        profileLinks: ['https://one.example', 'https://one.example'],
      },
    })
    await act(async () => finish())
    expect(container).toHaveTextContent(copy.status.profileSaved)
    expect(inputs()[1]).toHaveValue('https://one.example')
    expect(navigation.refresh).toHaveBeenCalledTimes(1)
    expect(mockRefetch).not.toHaveBeenCalled()
    expect(auth.getSession).not.toHaveBeenCalled()
    await act(async () => setInputValue(inputs()[1], 'unsaved'))
    await act(async () => root.render(null))
    await act(async () => renderSettings(root, 'en', ProfileSettings))
    expect(inputs()[1]).toHaveValue('https://one.example')
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => url === '/api/users/me/profile')).toEqual([
      ['/api/users/me/profile'],
      ['/api/users/me/profile'],
    ])
  })

  it.each([{}, { username: 'another-user' }])(
    'saves without refreshing unrelated pages %j',
    async (params) => {
      navigation.params.mockReturnValue(params)
      auth.updateUser.mockResolvedValueOnce({ error: null })
      await act(async () => renderSettings(root, 'en', ProfileSettings))
      await act(async () => container.querySelector('textarea')!.form!.requestSubmit())
      expect(container).toHaveTextContent(
        getPublicCopy('en').workspace.settingsModal.profile.status.profileSaved
      )
      const copy = getPublicCopy('en').workspace.settingsModal.profile
      await act(async () => click(findButtonByText(container, copy.editName)))
      await act(async () => setInputValue(container.querySelector('#displayName')!, 'Ada Example'))
      await act(async () => click(findButtonByText(container, copy.saveName)))
      expect(container).toHaveTextContent('Ada Example')
      expect(navigation.refresh).not.toHaveBeenCalled()
    }
  )
})
