'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { createLogger } from '@/lib/logs/console/logger'
import type { WorkspaceFileRecord } from '@/lib/uploads/contexts/workspace'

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

export interface StorageInfo {
  usedBytes: number
  limitBytes: number
  percentUsed: number
}

interface UploadProgress {
  completed: number
  total: number
}

interface UsageResponse {
  success: boolean
  storage?: StorageInfo
  usage?: {
    tier?: {
      displayName?: string
      monthlyPriceUsd?: number | null
      yearlyPriceUsd?: number | null
    } | null
  }
}

function isPaidTierFromUsageTier(
  tier:
    | {
        monthlyPriceUsd?: number | null
        yearlyPriceUsd?: number | null
      }
    | null
    | undefined
) {
  return Math.max(tier?.monthlyPriceUsd ?? 0, tier?.yearlyPriceUsd ?? 0) > 0
}

interface FilesResponse {
  success: boolean
  files: WorkspaceFileRecord[]
}

export function useWorkspaceFilesManager(workspaceId?: string | null) {
  const t = useTranslations('workspace.files')
  const currentWorkspace = useRef(workspaceId)
  currentWorkspace.current = workspaceId
  const filesRequest = useRef(0)
  const storageRequest = useRef(0)
  const [files, setFiles] = useState<WorkspaceFileRecord[]>([])
  const [loading, setLoading] = useState(true)
  const [uploading, setUploading] = useState(false)
  const [deletingFileId, setDeletingFileId] = useState<string | null>(null)
  const [uploadError, setUploadError] = useState<string | null>(null)
  const [uploadProgress, setUploadProgress] = useState<UploadProgress>({ completed: 0, total: 0 })
  const [storageInfo, setStorageInfo] = useState<StorageInfo | null>(null)
  const [tierDisplayName, setTierDisplayName] = useState<string>(t('billingTierFallback'))
  const [isPaidTier, setIsPaidTier] = useState(false)
  const [storageLoading, setStorageLoading] = useState(true)

  const loadFiles = useCallback(async () => {
    if (!workspaceId) return
    const requestId = ++filesRequest.current
    const current = () =>
      currentWorkspace.current === workspaceId && requestId === filesRequest.current
    try {
      setLoading(true)
      const response = await fetch(`/api/workspaces/${workspaceId}/files`)
      const data: FilesResponse = await response.json()
      if (current() && response.ok && data.success) {
        setFiles(data.files)
      }
    } catch (error) {
      logger.error('Error loading workspace files:', error)
    } finally {
      if (current()) setLoading(false)
    }
  }, [workspaceId])

  const loadStorageInfo = useCallback(async () => {
    if (!workspaceId) return
    const requestId = ++storageRequest.current
    const current = () =>
      currentWorkspace.current === workspaceId && requestId === storageRequest.current
    try {
      setStorageLoading(true)
      const response = await fetch(
        `/api/users/me/usage-limits?${new URLSearchParams({ workspaceId })}`
      )
      const data: UsageResponse = await response.json()

      if (current() && response.ok && data.success && data.storage) {
        setStorageInfo(data.storage)
        setTierDisplayName(data.usage?.tier?.displayName || t('billingTierFallback'))
        setIsPaidTier(isPaidTierFromUsageTier(data.usage?.tier))
      }
    } catch (error) {
      logger.error('Error loading storage info:', error)
    } finally {
      if (current()) setStorageLoading(false)
    }
  }, [workspaceId])

  const uploadFiles = useCallback(
    async (list: FileList | File[]) => {
      if (!workspaceId) return

      const filesToUpload = Array.from(list)
      if (filesToUpload.length === 0) return

      try {
        setUploading(true)
        setUploadError(null)

        const unsupported: string[] = []
        const allowedFiles = filesToUpload.filter((file) => {
          const ext = file.name.split('.').pop()?.toLowerCase() ?? ''
          const ok = SUPPORTED_EXTENSIONS.includes(ext as (typeof SUPPORTED_EXTENSIONS)[number])
          if (!ok) unsupported.push(file.name)
          return ok
        })

        setUploadProgress({ completed: 0, total: allowedFiles.length })
        let lastError: string | null = null

        for (let i = 0; i < allowedFiles.length; i++) {
          const selectedFile = allowedFiles[i]
          try {
            const formData = new FormData()
            formData.append('file', selectedFile)

            const response = await fetch(`/api/workspaces/${workspaceId}/files`, {
              method: 'POST',
              body: formData,
            })

            const data = await response.json()
            if (!data.success) {
              lastError = data.error || t('upload.failed')
            } else {
              setUploadProgress({ completed: i + 1, total: allowedFiles.length })
            }
          } catch (error) {
            logger.error('Error uploading file:', error)
            lastError = t('upload.failed')
          }
        }

        await loadFiles()
        await loadStorageInfo()

        if (unsupported.length) {
          lastError = t('upload.unsupportedFileType', { files: unsupported.join(', ') })
        }

        if (lastError) {
          setUploadError(lastError)
        }
      } catch (error) {
        logger.error('Error uploading file:', error)
        setUploadError(t('upload.failed'))
        setTimeout(() => setUploadError(null), 5000)
      } finally {
        setUploading(false)
        setUploadProgress({ completed: 0, total: 0 })
      }
    },
    [workspaceId, loadFiles, loadStorageInfo]
  )

  const downloadFile = useCallback(
    async (file: WorkspaceFileRecord) => {
      if (!workspaceId) return

      try {
        const response = await fetch(`/api/workspaces/${workspaceId}/files/${file.id}/download`, {
          method: 'POST',
        })
        const data = await response.json()
        if (data.success && data.downloadUrl) {
          window.open(data.downloadUrl, '_blank')
        }
      } catch (error) {
        logger.error('Error downloading file:', error)
      }
    },
    [workspaceId]
  )

  const deleteFile = useCallback(
    async (file: WorkspaceFileRecord) => {
      if (!workspaceId) return

      const previousFiles = files
      const current = () => currentWorkspace.current === workspaceId
      const requestId = ++filesRequest.current
      try {
        setDeletingFileId(file.id)
        setFiles((prev) => prev.filter((f) => f.id !== file.id))
        const response = await fetch(`/api/workspaces/${workspaceId}/files/${file.id}`, {
          method: 'DELETE',
        })
        const data = await response.json()
        if (!current()) return
        if (!response.ok || !data.success) {
          setFiles(previousFiles)
          if (requestId === filesRequest.current) setLoading(false)
          logger.error('Failed to delete file:', data.error)
          return
        }
        setFiles((prev) => prev.filter((f) => f.id !== file.id))
        await Promise.all([loadFiles(), loadStorageInfo()])
      } catch (error) {
        logger.error('Error deleting file:', error)
        if (current()) {
          setFiles(previousFiles)
          await Promise.all([loadFiles(), loadStorageInfo()])
        }
      } finally {
        if (current()) setDeletingFileId(null)
      }
    },
    [workspaceId, files, loadFiles, loadStorageInfo]
  )

  useEffect(() => {
    currentWorkspace.current = workspaceId
    setFiles([])
    setStorageInfo(null)
    setTierDisplayName(t('billingTierFallback'))
    setIsPaidTier(false)
    if (!workspaceId) return
    void loadFiles()
    void loadStorageInfo()
    return () => {
      currentWorkspace.current = undefined
      filesRequest.current++
      storageRequest.current++
    }
  }, [workspaceId, loadFiles, loadStorageInfo])

  return {
    files,
    loading,
    uploading,
    deletingFileId,
    uploadError,
    uploadProgress,
    storageInfo,
    storageLoading,
    tierDisplayName,
    isPaidTier,
    loadFiles,
    loadStorageInfo,
    uploadFiles,
    downloadFile,
    deleteFile,
  }
}
