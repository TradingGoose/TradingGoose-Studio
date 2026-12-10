/** @vitest-environment jsdom */
import { act } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { TeamProfile } from './team-profile'

const mocks = vi.hoisted(() => ({
  upload: null as any,
  create: vi.fn(),
  update: vi.fn(),
  personal: vi.fn(),
  checkSlug: vi.fn(),
}))
vi.mock('@/lib/auth-client', () => ({
  client: { updateUser: mocks.personal, organization: { checkSlug: mocks.checkSlug } },
}))
vi.mock('../hooks/use-profile-picture-upload', () => ({
  useProfilePictureUpload: (options: any) => {
    mocks.upload = options
    return {
      previewUrl: options.currentImage,
      isUploading: false,
      fileInputRef: { current: null },
      handleThumbnailClick: vi.fn(),
      handleFileChange: vi.fn(),
    }
  },
}))
vi.mock('@/hooks/queries/organization', () => ({
  organizationMutationOptions: {
    createOrganization: () => ({ mutationFn: mocks.create }),
    updateProfile: () => ({ mutationFn: mocks.update }),
  },
}))
vi.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children }: any) => <div>{children}</div>,
  DialogContent: ({ children }: any) => <div>{children}</div>,
  DialogFooter: ({ children }: any) => <div>{children}</div>,
  DialogTitle: ({ children }: any) => <h2>{children}</h2>,
}))
it.each([false, true])(
  'A10 shared team profile keeps uploaded avatar as draft until save (editing: %s)',
  async (editing) => {
    vi.clearAllMocks()
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    mocks.create.mockResolvedValue({ organizationId: 'B' })
    mocks.update.mockResolvedValue({ success: true })
    mocks.checkSlug.mockResolvedValue({ data: { status: true } })
    const node = document.createElement('div')
    const root = createRoot(node)
    const client = new QueryClient()
    const close = vi.fn()
    try {
      await act(async () =>
        root.render(
          <QueryClientProvider client={client}>
            <TeamProfile
              organization={
                editing
                  ? { id: 'B', name: 'Team', slug: 'chosen-team', logo: '/old.png' }
                  : undefined
              }
              suggestedName='Team'
              onClose={close}
              onCreated={vi.fn()}
            />
          </QueryClientProvider>
        )
      )
      expect(node.querySelectorAll('input:not([type=file])')).toHaveLength(2)
      if (!editing) {
        await act(async () => {
          const input = node.querySelector<HTMLInputElement>('#team-profile-slug')!
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
            input,
            'chosen-team'
          )
          input.dispatchEvent(new Event('input', { bubbles: true }))
        })
      }
      await act(async () => mocks.upload.onUpload('/uploaded-team.png'))
      expect(mocks.create).not.toHaveBeenCalled()
      expect(mocks.update).not.toHaveBeenCalled()
      expect(mocks.personal).not.toHaveBeenCalled()
      const submit = [...node.querySelectorAll('button')].at(-1)!
      await act(async () => submit.click())
      expect(editing ? mocks.update : mocks.create).toHaveBeenCalledWith(
        editing
          ? { organizationId: 'B', name: 'Team', slug: 'chosen-team', logo: '/uploaded-team.png' }
          : { name: 'Team', slug: 'chosen-team', logo: '/uploaded-team.png' },
        expect.anything()
      )
      expect(close).toHaveBeenCalledOnce()
      expect(mocks.checkSlug).toHaveBeenCalledTimes(editing ? 0 : 1)
      expect(mocks.personal).not.toHaveBeenCalled()
    } finally {
      await act(async () => root.unmount())
      client.clear()
      vi.unstubAllGlobals()
    }
  }
)
