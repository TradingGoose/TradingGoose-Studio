import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { upload as uploadToVercelBlob } from '@vercel/blob/client'
import { createLogger } from '@/lib/logs/console/logger'

const logger = createLogger('ProfilePictureUpload')
const MAX_FILE_SIZE = 5 * 1024 * 1024 // 5MB
const ACCEPTED_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/jpg']

interface ProfilePictureUploadMessages {
  fileTooLarge: (fileName: string) => string
  unsupportedFormat: (fileName: string) => string
  uploadFailed: string
}

interface UseProfilePictureUploadProps {
  messages: ProfilePictureUploadMessages
  onUpload: (url: string, authorization: string) => void | Promise<void>
  onError?: (error: string) => void
  currentImage?: string | null
}

export async function releaseProfileUpload(authorization: string) {
  try {
    const response = await fetch('/api/files/upload', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientUploadAuthorization: authorization }),
      keepalive: true,
    })
    if (!response.ok) throw new Error('Image cleanup failed')
  } catch (error) {
    logger.warn('Unable to clean up an uploaded image', error)
  }
}

export function useProfilePictureUpload({
  messages,
  onUpload,
  onError,
  currentImage,
}: UseProfilePictureUploadProps) {
  const previewRef = useRef<string | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const mounted = useRef(true)
  const [previewUrl, setPreviewUrl] = useState<string | null>(currentImage || null)
  const [isUploading, setIsUploading] = useState(false)

  useEffect(() => {
    if (previewRef.current && previewRef.current !== currentImage) {
      URL.revokeObjectURL(previewRef.current)
      previewRef.current = null
    }
    setPreviewUrl(currentImage || null)
  }, [currentImage])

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
    async (file: File | undefined) => {
      if (!file) return
      if (file.size > MAX_FILE_SIZE) return onError?.(messages.fileTooLarge(file.name))
      if (!ACCEPTED_IMAGE_TYPES.includes(file.type))
        return onError?.(messages.unsupportedFormat(file.name))

      const newPreviewUrl = URL.createObjectURL(file)

      if (previewRef.current) {
        URL.revokeObjectURL(previewRef.current)
      }

      setPreviewUrl(newPreviewUrl)
      previewRef.current = newPreviewUrl

      setIsUploading(true)
      let authorization: string | undefined
      try {
        const uploaded = await uploadFileToServer(file)
        authorization = uploaded.authorization
        if (!mounted.current) return await releaseProfileUpload(authorization)

        URL.revokeObjectURL(newPreviewUrl)
        previewRef.current = null
        setPreviewUrl(uploaded.url)

        await onUpload(uploaded.url, authorization)
      } catch (error) {
        // The server checks committed references under the same key lock as profile writes.
        if (authorization) void releaseProfileUpload(authorization)
        const errorMessage = error instanceof Error ? error.message : messages.uploadFailed
        onError?.(errorMessage)

        URL.revokeObjectURL(newPreviewUrl)
        previewRef.current = null
        setPreviewUrl(currentImage || null)
      } finally {
        setIsUploading(false)
        if (fileInputRef.current) fileInputRef.current.value = ''
      }
    },
    [onUpload, onError, uploadFileToServer, messages, currentImage]
  )

  useLayoutEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (previewRef.current) {
        URL.revokeObjectURL(previewRef.current)
      }
    }
  }, [])

  return {
    previewUrl,
    fileInputRef,
    handleFile,
    isUploading,
  }
}
