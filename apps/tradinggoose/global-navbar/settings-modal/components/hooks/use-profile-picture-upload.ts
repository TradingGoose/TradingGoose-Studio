import { useCallback, useEffect, useRef, useState } from 'react'
import { upload as uploadToVercelBlob } from '@vercel/blob/client'
import { createLogger } from '@/lib/logs/console/logger'
import { MAX_PROFILE_PICTURE_SIZE } from '@/lib/uploads/utils/validation'

const logger = createLogger('ProfilePictureUpload')
const ACCEPTED_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/jpg']

interface ProfilePictureUploadMessages {
  fileTooLarge: (fileName: string) => string
  unsupportedFormat: (fileName: string) => string
  uploadFailed: string
}

interface UseProfilePictureUploadProps {
  messages: ProfilePictureUploadMessages
  onUpload: (url: string | null, authorization?: string) => void | Promise<void>
  onError?: (error: string) => void
  currentImage?: string | null
}

type UploadReceipt = { authorization: string; submitted: boolean }

export function useProfilePictureUpload({
  messages,
  onUpload,
  onError,
  currentImage,
}: UseProfilePictureUploadProps) {
  const fileInputRef = useRef<HTMLInputElement>(null)
  const receiptRef = useRef<UploadReceipt | null>(null)
  const mounted = useRef(true)
  const [localPreview, setLocalPreview] = useState<string | null>(null)
  const [isUploading, setIsUploading] = useState(false)

  const release = useCallback(async (receipt: UploadReceipt | null) => {
    if (!receipt || receipt.submitted) return
    try {
      const response = await fetch('/api/files/upload', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientUploadAuthorization: receipt.authorization }),
        keepalive: true,
      })
      if (!response.ok) throw new Error('Image cleanup failed')
    } catch (error) {
      logger.warn('Unable to clean up an uploaded image', error)
    }
  }, [])

  const persist = useCallback(
    async <T>(save: (authorization: string | null) => T | Promise<T>): Promise<T> => {
      if (!mounted.current) throw new DOMException('Profile closed', 'AbortError')
      const receipt = receiptRef.current
      // A rejected client request does not prove that the server stopped saving.
      if (receipt) receipt.submitted = true
      return save(receipt?.authorization ?? null)
    },
    []
  )

  useEffect(() => {
    return () => {
      if (localPreview) URL.revokeObjectURL(localPreview)
    }
  }, [localPreview])

  const uploadFileToServer = useCallback(
    async (file: File): Promise<{ url: string; authorization: string }> => {
      try {
        const presignedResponse = await fetch('/api/files/presigned?type=profile-pictures', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            fileName: file.name,
            contentType: file.type,
            fileSize: file.size,
          }),
        })

        if (!presignedResponse.ok) throw new Error(messages.uploadFailed)
        const presignedData = await presignedResponse.json()

        if (presignedData.storageProvider === 'vercel') {
          await uploadToVercelBlob(presignedData.fileInfo.key, file, {
            access: presignedData.blobAccess,
            handleUploadUrl: '/api/files/vercel/client-upload?type=profile-pictures',
            clientPayload: JSON.stringify({
              clientUploadAuthorization: presignedData.clientUploadAuthorization,
              contentType: file.type,
              fileName: file.name,
              fileSize: file.size,
              pathname: presignedData.fileInfo.key,
            }),
            contentType: file.type,
          })
        } else if (presignedData.directUploadSupported) {
          const uploadResponse = await fetch(presignedData.presignedUrl, {
            method: 'PUT',
            body: file,
            headers: { 'Content-Type': file.type, ...presignedData.uploadHeaders },
          })

          if (!uploadResponse.ok) {
            const responseText = await uploadResponse.text()
            throw new Error(`Direct upload failed: ${uploadResponse.status} - ${responseText}`)
          }
        } else {
          const formData = new FormData()
          formData.append('file', file)
          const response = await fetch('/api/files/upload?type=profile-pictures', {
            method: 'POST',
            body: formData,
          })
          if (!response.ok) {
            const errorData = await response.json().catch(() => ({ error: response.statusText }))
            throw new Error(errorData.error || `Failed to upload file: ${response.status}`)
          }
          const data = await response.json()
          return { url: data.path, authorization: data.clientUploadAuthorization }
        }
        return {
          url: presignedData.fileInfo.path,
          authorization: presignedData.clientUploadAuthorization,
        }
      } catch (error) {
        logger.error('Failed to upload profile picture', error)
        throw new Error(messages.uploadFailed)
      }
    },
    [messages.uploadFailed]
  )

  const handleFile = useCallback(
    async (file: File | null | undefined) => {
      if (file === undefined || isUploading) return
      if (file && file.size > MAX_PROFILE_PICTURE_SIZE)
        return onError?.(messages.fileTooLarge(file.name))
      if (file && !ACCEPTED_IMAGE_TYPES.includes(file.type))
        return onError?.(messages.unsupportedFormat(file.name))

      setIsUploading(true)
      let receipt: UploadReceipt | null = null
      try {
        if (file === null) {
          await onUpload(null)
          return
        }
        setLocalPreview(URL.createObjectURL(file))
        const uploaded = await uploadFileToServer(file)
        receipt = { authorization: uploaded.authorization, submitted: false }
        void release(receiptRef.current)
        receiptRef.current = receipt
        if (!mounted.current) {
          receiptRef.current = null
          await release(receipt)
          return
        }

        await onUpload(uploaded.url, uploaded.authorization)
      } catch (error) {
        if (receipt) {
          if (receiptRef.current === receipt) receiptRef.current = null
          void release(receipt)
        }
        onError?.(error instanceof Error ? error.message : messages.uploadFailed)
      } finally {
        setLocalPreview(null)
        setIsUploading(false)
        if (fileInputRef.current) fileInputRef.current.value = ''
      }
    },
    [onUpload, onError, uploadFileToServer, messages, release, isUploading]
  )

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      void release(receiptRef.current)
      receiptRef.current = null
    }
  }, [release])

  return {
    previewUrl: localPreview || currentImage || null,
    fileInputRef,
    handleFile,
    isUploading,
    persist,
  }
}
