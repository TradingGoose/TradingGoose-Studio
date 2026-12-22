'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import type { getStorageDisplay } from '@/lib/billing/storage'
import { createLogger } from '@/lib/logs/console/logger'
import type { WorkspaceFileRecord } from '@/lib/uploads/contexts/workspace'
import type { WorkspaceBillingOwner } from '@/hooks/queries/workspace'

const logger = createLogger('WorkspaceFilesManager')

export const SUPPORTED_EXTENSIONS = [
  'pdf',
  'csv',
  'doc',
  'docx',
  'txt',
  'md',
  'xlsx',
  'xls',
  'html',
  'htm',
  'pptx',
  'ppt',
] as const

export const ACCEPT_ATTR = '.pdf,.csv,.doc,.docx,.txt,.md,.xlsx,.xls,.html,.htm,.pptx,.ppt'

type StorageDisplay = Awaited<ReturnType<typeof getStorageDisplay>>

async function readAccount(workspaceId: string) {
  const response = await fetch(`/api/workspaces/${workspaceId}`, { cache: 'no-store' })
  if (!response.ok) throw new Error('Cannot verify workspace access')
  const { workspace } = await response.json()
  const owner: WorkspaceBillingOwner = workspace.billingOwner
  const id =
    owner.type === 'organization' ? owner.organizationId : owner.type === 'user' && owner.userId
  const { updatedAt } = workspace
  if (workspace.id !== workspaceId || !id || typeof updatedAt !== 'string' || !updatedAt) {
    throw new Error('Cannot verify workspace billing owner')
  }
  return { payer: `${owner.type}:${id}`, updatedAt }
}

export function useWorkspaceFilesManager(workspaceId: string) {
  const t = useTranslations('workspace.files')
  const [files, setFiles] = useState<WorkspaceFileRecord[]>([])
  const [loading, setLoading] = useState(true)
  const [uploading, setUploading] = useState(false)
  const [deletingFileId, setDeletingFileId] = useState<string | null>(null)
  const [uploadError, setUploadError] = useState<string | null>(null)
  const [uploadProgress, setUploadProgress] = useState({ completed: 0, total: 0 })
  const [display, setDisplay] = useState<StorageDisplay | null>(null)
  const [storageLoading, setStorageLoading] = useState(true)
  const account = useRef<Awaited<ReturnType<typeof readAccount>> | null>(null)
  const generation = useRef(0)
  const request = useRef(0)

  const refresh = useCallback(() => {
    const sequence = ++request.current
    const current = () => request.current === sequence

    const loadFiles = async () => {
      try {
        const response = await fetch(`/api/workspaces/${workspaceId}/files`, { cache: 'no-store' })
        if (!response.ok) return
        const data = await response.json()
        if (current() && data.success && Array.isArray(data.files)) setFiles(data.files)
      } catch (error) {
        logger.error('Error loading workspace files:', error)
      } finally {
        if (current()) setLoading(false)
      }
    }

    const loadStorage = async () => {
      setStorageLoading(true)
      try {
        // The display response deliberately contains no payer identity.
        let before = account.current ?? (await readAccount(workspaceId))
        const query = new URLSearchParams({ workspaceId })
        while (current()) {
          let next: StorageDisplay | null = null
          try {
            const response = await fetch(`/api/users/me/usage-limits?${query}`, {
              cache: 'no-store',
            })
            if (response.ok) {
              const data = await response.json()
              if (data.success && data.storage) next = data
            } else if (current() && (response.status === 401 || response.status === 403)) {
              setDisplay(null)
            }
          } catch (error) {
            logger.error('Error loading storage info:', error)
          }
          if (!current()) return
          const after = await readAccount(workspaceId)
          if (!current()) return
          account.current = after
          if (before.payer !== after.payer) setDisplay(null)
          else if (!next || before.updatedAt === after.updatedAt) {
            if (next) setDisplay(next)
            return
          }
          before = after
        }
      } catch (error) {
        if (!current()) return
        account.current = null
        setDisplay(null)
        logger.error('Error verifying workspace storage:', error)
      } finally {
        if (current()) setStorageLoading(false)
      }
    }

    void loadFiles()
    void loadStorage()
  }, [workspaceId])

  useEffect(() => {
    setFiles([])
    setLoading(true)
    setUploading(false)
    setUploadProgress({ completed: 0, total: 0 })
    setUploadError(null)
    setDeletingFileId(null)
    setDisplay(null)
    refresh()
    const onAuthorityChange = (event: Event) => {
      const { workspaceIds } = (event as CustomEvent<{ workspaceIds: string[] }>).detail
      if (!workspaceIds.includes(workspaceId)) return
      account.current = null
      setDisplay(null)
      refresh()
    }
    window.addEventListener('workspace-authority-changed', onAuthorityChange)
    return () => {
      generation.current++
      request.current++
      account.current = null
      window.removeEventListener('workspace-authority-changed', onAuthorityChange)
    }
  }, [workspaceId, refresh])

  async function uploadFiles(list: FileList | File[]) {
    if (!list.length) return
    const active = generation.current
    setUploading(true)
    setUploadError(null)
    const unsupported: string[] = []
    const allowedFiles = Array.from(list).filter((file) => {
      const ext = file.name.split('.').pop()?.toLowerCase() ?? ''
      const ok = SUPPORTED_EXTENSIONS.includes(ext as (typeof SUPPORTED_EXTENSIONS)[number])
      if (!ok) unsupported.push(file.name)
      return ok
    })

    const total = allowedFiles.length
    setUploadProgress({ completed: 0, total })
    let lastError: string | null = null
    for (const [i, file] of allowedFiles.entries()) {
      try {
        const formData = new FormData()
        formData.append('file', file)
        const response = await fetch(`/api/workspaces/${workspaceId}/files`, {
          method: 'POST',
          body: formData,
        })
        const data = await response.json()
        if (active !== generation.current) return
        if (!response.ok || !data.success) lastError = data.error || t('upload.failed')
        else setUploadProgress({ completed: i + 1, total })
      } catch (error) {
        if (active !== generation.current) return
        logger.error('Error uploading file:', error)
        lastError = t('upload.failed')
      }
    }
    if (unsupported.length) {
      lastError = t('upload.unsupportedFileType', { files: unsupported.join(', ') })
    }
    setUploadError(lastError)
    setUploading(false)
    setUploadProgress({ completed: 0, total: 0 })
    refresh()
  }

  async function downloadFile(file: WorkspaceFileRecord) {
    if (file.workspaceId !== workspaceId) return
    const active = generation.current
    try {
      const response = await fetch(`/api/workspaces/${workspaceId}/files/${file.id}/download`, {
        method: 'POST',
      })
      const data = await response.json()
      if (active === generation.current && response.ok && data.success && data.downloadUrl) {
        window.open(data.downloadUrl, '_blank')
      }
    } catch (error) {
      logger.error('Error downloading file:', error)
    }
  }

  async function deleteFile(file: WorkspaceFileRecord) {
    if (file.workspaceId !== workspaceId) return
    const active = generation.current
    setDeletingFileId(file.id)
    try {
      const response = await fetch(`/api/workspaces/${workspaceId}/files/${file.id}`, {
        method: 'DELETE',
      })
      if (!response.ok) {
        logger.error('Failed to delete file:', response.status)
        // Only authorization failures establish that the route rejected the deletion.
        if (response.status === 401 || response.status === 403) return
      } else {
        const data = await response.json()
        if (active !== generation.current || data.success === false) return
        if (data.success === true) setFiles((rows) => rows.filter((row) => row.id !== file.id))
      }
    } catch (error) {
      logger.error('Error deleting file:', error)
    } finally {
      if (active === generation.current) setDeletingFileId((id) => (id === file.id ? null : id))
    }
    if (active === generation.current) refresh()
  }

  return {
    files,
    loading,
    uploading,
    deletingFileId,
    uploadError,
    uploadProgress,
    storageInfo: display?.storage ?? null,
    storageLoading,
    tierDisplayName: display?.tier?.displayName ?? t('billingTierFallback'),
    isPaidTier: display?.tier?.isPaid ?? false,
    uploadFiles,
    downloadFile,
    deleteFile,
  }
}
