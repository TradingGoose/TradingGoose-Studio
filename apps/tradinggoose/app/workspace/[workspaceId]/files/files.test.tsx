/** @vitest-environment jsdom */

import type React from 'react'
import { act } from 'react'
import { NextIntlClientProvider } from 'next-intl'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getPublicCopy } from '@/i18n/public-copy'
import type { LocaleCode } from '@/i18n/utils'

const mockUseWorkspaceFilesManager = vi.fn()
const mockUseUserPermissionsContext = vi.fn()
let mockWorkspaceId = 'ws-1'
vi.mock('next/navigation', () => ({ useParams: () => ({ workspaceId: mockWorkspaceId }) }))

vi.mock('@/app/workspace/[workspaceId]/files/hooks/use-workspace-files', () => ({
  ACCEPT_ATTR: '.pdf',
  useWorkspaceFilesManager: (...args: unknown[]) => mockUseWorkspaceFilesManager(...args),
}))

vi.mock('@/app/workspace/[workspaceId]/providers/workspace-permissions-provider', () => ({
  useUserPermissionsContext: () => mockUseUserPermissionsContext(),
}))

vi.mock('@/components/ui', () => ({
  Alert: ({ children }: { children?: React.ReactNode }) => <div role='alert'>{children}</div>,
  AlertDescription: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  AlertDialog: ({ open, children }: { open: boolean; children: React.ReactNode }) =>
    open ? <div role='alertdialog'>{children}</div> : null,
  AlertDialogCancel: ({ children }: { children?: React.ReactNode }) => <button>{children}</button>,
  AlertDialogContent: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  AlertDialogDescription: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  AlertDialogFooter: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  AlertDialogHeader: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  AlertDialogTitle: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  Button: 'button',
  Input: 'input',
  Progress: ({ value }: { value?: number }) => <div data-progress={value ?? 0} />,
  Skeleton: () => <div data-testid='skeleton' />,
}))

vi.mock('@/global-navbar', () => ({ GlobalNavbarHeader: () => null }))

vi.mock('@/app/workspace/[workspaceId]/knowledge/components', () => ({
  getDocumentIcon: () => () => null,
}))

async function renderWorkspaceFiles(root: Root, locale: LocaleCode) {
  const { WorkspaceFiles } = await import('./files')
  root.render(
    <NextIntlClientProvider locale={locale} messages={getPublicCopy(locale)} timeZone='UTC'>
      <WorkspaceFiles />
    </NextIntlClientProvider>
  )
}

describe('WorkspaceFiles', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.clearAllMocks()
    mockWorkspaceId = 'ws-1'
    mockUseWorkspaceFilesManager.mockReturnValue({
      files: [],
      deletingFileId: null,
      deleteFile: vi.fn(),
    })
    mockUseUserPermissionsContext.mockReturnValue({ canEdit: false })

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  })

  it.each(['zh', 'en'] as const)('renders the table headers in %s', async (locale) => {
    await act(() => renderWorkspaceFiles(root, locale))
    const headers = container.querySelector('thead')?.textContent
    const en = ['Name', 'Size', 'Uploaded', 'Actions']
    for (const text of locale === 'en' ? en : ['名称', '大小', '上传时间', '操作'])
      expect(headers).toContain(text)
    if (locale === 'zh') for (const text of en) expect(headers).not.toContain(text)
  })

  async function confirmDeletion() {
    const file = { id: 'a', name: 'a.txt', size: 10, uploadedAt: new Date(), workspaceId: 'ws-1' }
    mockUseWorkspaceFilesManager().files = [file]
    mockUseUserPermissionsContext.mockReturnValue({ canEdit: true })
    await act(() => renderWorkspaceFiles(root, 'en'))
    act(() =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Delete a.txt"]')?.click()
    )
    expect(container.querySelector('[role="alertdialog"]')?.textContent).toContain('a.txt')

    return file
  }

  it('retains the retry target when the refreshed list no longer contains the file', async () => {
    const file = await confirmDeletion()
    const manager = mockUseWorkspaceFilesManager()
    manager.deleteFile.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    const submit = () =>
      act(async () => {
        container
          .querySelector<HTMLButtonElement>('[role="alertdialog"] button:last-child')
          ?.click()
      })
    await submit()
    manager.files = []
    await act(() => renderWorkspaceFiles(root, 'en'))
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Try again')
    await submit()
    expect(manager.deleteFile.mock.calls).toEqual([[file], [file]])
    expect(container.querySelector('[role="alertdialog"]')).toBeNull()
  })

  it('discards a pending deletion when navigating to another workspace', async () => {
    await confirmDeletion()
    mockWorkspaceId = 'ws-2'
    await act(() => renderWorkspaceFiles(root, 'en'))
    expect(container.querySelector('[role="alertdialog"]')).toBeNull()
  })

  it.each(['Upload failed', null])(
    'renders only the current upload error (%s)',
    async (uploadError) => {
      mockUseWorkspaceFilesManager().uploadError = uploadError
      await act(() => renderWorkspaceFiles(root, 'en'))
      const alerts = container.querySelectorAll('[role="alert"]')
      expect(alerts).toHaveLength(uploadError ? 1 : 0)
      if (uploadError) expect(alerts[0]?.textContent).toContain(uploadError)
    }
  )
})
