'use client'

import * as React from 'react'
import { generateWorkspaceName } from '@/lib/naming'
import { useRouter } from '@/i18n/navigation'
import { useWorkflowRegistry } from '@/stores/workflows/registry/store'
import type { Workspace } from './types'
import { getWorkspaceSwitchPath, type WorkspaceNavKey } from './utils'

interface UseWorkspaceSwitcherOptions {
  enabled: boolean
  userId?: string | null
  workspaceId?: string
  section?: WorkspaceNavKey | null
}

export function useWorkspaceSwitcher({
  enabled,
  userId,
  workspaceId,
  section,
}: UseWorkspaceSwitcherOptions) {
  const { push } = useRouter()
  const switchToWorkspace = useWorkflowRegistry((state) => state.switchToWorkspace)
  const canManageWorkspaces = true
  const [workspaces, setWorkspaces] = React.useState<Workspace[]>([])
  const [activeWorkspace, setActiveWorkspace] = React.useState<Workspace | null>(null)
  const [isWorkspacesLoading, setIsWorkspacesLoading] = React.useState(enabled)
  const [isCreatingWorkspace, setIsCreatingWorkspace] = React.useState(false)
  const [workspaceMenuOpen, setWorkspaceMenuOpen] = React.useState(false)
  const [hoveredWorkspaceId, setHoveredWorkspaceId] = React.useState<string | null>(null)
  const [editingWorkspaceId, setEditingWorkspaceId] = React.useState<string | null>(null)
  const [editingWorkspaceName, setEditingWorkspaceName] = React.useState('')
  const [isRenamingWorkspace, setIsRenamingWorkspace] = React.useState(false)
  const [renameError, setRenameError] = React.useState<string | null>(null)
  const [inviteWorkspace, setInviteWorkspace] = React.useState<Workspace | null>(null)
  const [deleteDialogOpen, setDeleteDialogOpen] = React.useState(false)
  const [workspaceToDelete, setWorkspaceToDelete] = React.useState<Workspace | null>(null)
  const [isDeletingWorkspace, setIsDeletingWorkspace] = React.useState(false)
  const [deleteError, setDeleteError] = React.useState<string | null>(null)

  const workspaceRequest = React.useRef(0)
  const fetchWorkspaces = React.useCallback(async () => {
    const request = ++workspaceRequest.current
    const applyWorkspaces = (items: Workspace[]) => {
      if (request !== workspaceRequest.current) return
      setWorkspaces(items)
      setActiveWorkspace(
        (current) => items.find((ws) => ws.id === (workspaceId ?? current?.id)) ?? items[0] ?? null
      )
      setInviteWorkspace(
        (current) => items.find((ws) => ws.id === current?.id && ws.permissions === 'admin') ?? null
      )
    }
    if (!enabled) {
      applyWorkspaces([])
      setIsWorkspacesLoading(false)
      return
    }

    setIsWorkspacesLoading(true)
    try {
      const response = await fetch('/api/workspaces')
      if (request !== workspaceRequest.current) return
      if (!response.ok) return applyWorkspaces([])

      const data = (await response.json()) as { workspaces?: Workspace[] }
      applyWorkspaces(data.workspaces ?? [])
    } catch (error) {
      if (request !== workspaceRequest.current) return
      console.error('Error fetching workspaces:', error)
      applyWorkspaces([])
    } finally {
      if (request === workspaceRequest.current) setIsWorkspacesLoading(false)
    }
  }, [enabled, workspaceId])

  React.useEffect(() => {
    void fetchWorkspaces()
    const refresh = (event: Event) => {
      const detail = (event as CustomEvent<{ userId?: string }>).detail
      if (!detail.userId || detail.userId === userId) void fetchWorkspaces()
    }
    window.addEventListener('workspace-authority-changed', refresh)
    return () => {
      workspaceRequest.current++
      window.removeEventListener('workspace-authority-changed', refresh)
    }
  }, [userId, fetchWorkspaces])

  const handleSwitchWorkspace = React.useCallback(
    async (workspace: Workspace) => {
      setActiveWorkspace(workspace)
      setWorkspaceMenuOpen(false)

      if (workspaceId === workspace.id) {
        return
      }

      if (workspaceId) {
        try {
          await switchToWorkspace(workspace.id)
        } catch (error) {
          console.error('Failed to reset workflow state during workspace switch', error)
        }
      }

      push(getWorkspaceSwitchPath(workspace.id, section))
    },
    [push, section, switchToWorkspace, workspaceId]
  )

  const handleCreateWorkspace = React.useCallback(async () => {
    if (!canManageWorkspaces) {
      return
    }

    if (isCreatingWorkspace) {
      return
    }

    setIsCreatingWorkspace(true)
    try {
      const workspaceName = await generateWorkspaceName()
      const response = await fetch('/api/workspaces', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: workspaceName }),
      })

      if (!response.ok) {
        const error = await response.json().catch(() => null)
        throw new Error(error?.error ?? 'Failed to create workspace')
      }

      const data = (await response.json()) as { workspace?: Workspace }
      await fetchWorkspaces()

      if (data.workspace) {
        await handleSwitchWorkspace(data.workspace)
      }
    } catch (error) {
      console.error('Error creating workspace:', error)
    } finally {
      setIsCreatingWorkspace(false)
    }
  }, [canManageWorkspaces, fetchWorkspaces, handleSwitchWorkspace, isCreatingWorkspace])

  const handleStartEditing = React.useCallback(
    (workspace: Workspace) => {
      if (!canManageWorkspaces) {
        return
      }

      if (workspace.permissions !== 'admin') {
        return
      }

      setEditingWorkspaceId(workspace.id)
      setEditingWorkspaceName(workspace.name)
      setRenameError(null)
    },
    [canManageWorkspaces]
  )

  const handleCancelEditing = React.useCallback(() => {
    setEditingWorkspaceId(null)
    setEditingWorkspaceName('')
    setRenameError(null)
    setIsRenamingWorkspace(false)
  }, [])

  const handleSaveWorkspaceName = React.useCallback(async () => {
    if (!canManageWorkspaces) {
      return
    }

    if (!editingWorkspaceId) {
      return
    }

    const newName = editingWorkspaceName.trim()
    if (!newName) {
      handleCancelEditing()
      return
    }

    setIsRenamingWorkspace(true)
    try {
      const response = await fetch(`/api/workspaces/${editingWorkspaceId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: newName }),
      })

      if (!response.ok) {
        const error = await response.json().catch(() => null)
        throw new Error(error?.error ?? 'Failed to rename workspace')
      }

      await fetchWorkspaces()
      handleCancelEditing()
    } catch (error) {
      setRenameError(error instanceof Error ? error.message : 'Failed to rename workspace')
    } finally {
      setIsRenamingWorkspace(false)
    }
  }, [
    canManageWorkspaces,
    editingWorkspaceId,
    editingWorkspaceName,
    fetchWorkspaces,
    handleCancelEditing,
  ])

  const handleInviteDialogChange = React.useCallback(
    (open: boolean) => {
      if (!canManageWorkspaces) {
        return
      }

      if (!open) setInviteWorkspace(null)
    },
    [canManageWorkspaces]
  )

  const handleOpenInviteDialog = React.useCallback(
    (workspace: Workspace) => {
      if (!canManageWorkspaces) {
        return
      }

      if (workspace.permissions !== 'admin') {
        return
      }

      setInviteWorkspace(workspace)
    },
    [canManageWorkspaces]
  )

  const handleDeleteDialogChange = React.useCallback(
    (open: boolean) => {
      if (!canManageWorkspaces) {
        return
      }

      if (!open) {
        setDeleteDialogOpen(false)
        setWorkspaceToDelete(null)
        setDeleteError(null)
        setIsDeletingWorkspace(false)
        return
      }

      setDeleteDialogOpen(true)
    },
    [canManageWorkspaces]
  )

  const handleConfirmDelete = React.useCallback(async () => {
    if (!canManageWorkspaces) {
      return
    }

    if (!workspaceToDelete) {
      return
    }

    setIsDeletingWorkspace(true)
    try {
      const response = await fetch(`/api/workspaces/${workspaceToDelete.id}`, {
        method: 'DELETE',
      })

      if (!response.ok) {
        const error = await response.json().catch(() => null)
        throw new Error(error?.error ?? 'Failed to delete workspace')
      }

      await fetchWorkspaces()
      if (workspaceToDelete.id === activeWorkspace?.id) {
        setWorkspaceMenuOpen(false)
      }
      handleDeleteDialogChange(false)
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : 'Failed to delete workspace')
    } finally {
      setIsDeletingWorkspace(false)
    }
  }, [
    canManageWorkspaces,
    workspaceToDelete,
    fetchWorkspaces,
    activeWorkspace?.id,
    handleDeleteDialogChange,
  ])

  return {
    canManageWorkspaces,
    activeWorkspace,
    workspaces,
    isWorkspacesLoading,
    isCreatingWorkspace,
    workspaceMenuOpen,
    setWorkspaceMenuOpen,
    hoveredWorkspaceId,
    setHoveredWorkspaceId,
    editingWorkspaceId,
    editingWorkspaceName,
    setEditingWorkspaceName,
    isRenamingWorkspace,
    renameError,
    handleStartEditing,
    handleCancelEditing,
    handleSaveWorkspaceName,
    handleSwitchWorkspace,
    handleCreateWorkspace,
    inviteDialogOpen: !!inviteWorkspace,
    handleInviteDialogChange,
    inviteWorkspace,
    handleOpenInviteDialog,
    deleteDialogOpen,
    handleDeleteDialogChange,
    workspaceToDelete,
    setWorkspaceToDelete,
    deleteError,
    isDeletingWorkspace,
    handleConfirmDelete,
  }
}
