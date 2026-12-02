/** @vitest-environment jsdom */
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { GlobalNavbar } from '../global-navbar'

vi.mock('next/navigation', () => ({ useSelectedLayoutSegments: () => [] }))
vi.mock('@/lib/auth-client', () => ({ useSession: () => ({ data: { user: { id: 'owner' } } }) }))
vi.mock('@/hooks/queries/organization', () => ({ useCurrentOrganizationAccessState: () => ({}) }))
vi.mock('../use-workspace-switcher', () => ({ useWorkspaceSwitcher: () => ({}) }))
vi.mock('../global-copilot-layout', () => ({ GlobalCopilotLayout: () => null }))
vi.mock('../components/sidebar-nav', () => ({
  SidebarNav: () => null,
  SidebarUsageIndicator: () => null,
}))
vi.mock('../components/user-menu', () => ({ UserMenu: () => null }))
vi.mock('../components/workspace-dialogs', () => ({ WorkspaceDialogs: () => null }))
vi.mock('../components/workspace-switcher', () => ({ WorkspaceSwitcher: () => null }))
vi.mock('../components/navbar-header', () => ({ NavbarHeader: () => null }))
vi.mock('../components/copilot-sidebar-toggle', () => ({ CopilotSidebarToggle: () => null }))
vi.mock('@/components/ui/sidebar', () => ({
  SidebarProvider: ({ children }: { children: ReactNode }) => children,
  Sidebar: () => null,
  SidebarInset: () => null,
  SidebarRail: () => null,
  SidebarHeader: () => null,
  SidebarContent: () => null,
  SidebarFooter: () => null,
}))
vi.mock('./settings-dialog', () => ({
  SettingsDialog: ({ open, section }: { open: boolean; section: string }) =>
    open ? <output>{section}</output> : null,
}))

it('opens Profile from the workspace event and defaults to Account', async () => {
  const container = document.createElement('div')
  const root = createRoot(container)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  try {
    await act(async () => root.render(<GlobalNavbar>{null}</GlobalNavbar>))
    await act(async () => {
      window.dispatchEvent(new CustomEvent('open-settings', { detail: { tab: 'profile' } }))
    })
    expect(container).toHaveTextContent('profile')
    await act(async () => {
      window.dispatchEvent(new CustomEvent('open-settings'))
    })
    expect(container).toHaveTextContent('account')
  } finally {
    await act(async () => root.unmount())
    vi.unstubAllGlobals()
  }
})
