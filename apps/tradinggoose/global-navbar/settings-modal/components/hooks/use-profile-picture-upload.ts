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
  onUpload?: (url: string | null) => void | Promise<void>
  onError?: (error: string) => void
  currentImage?: string | null
}

export function useProfilePictureUpload({
  messages,
  onUpload,
  onError,
  currentImage,
}: UseProfilePictureUploadProps) {
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [localPreview, setLocalPreview] = useState<string | null>(null)
  const [isUploading, setIsUploading] = useState(false)

  useEffect(() => {
    return () => {
      if (localPreview) URL.revokeObjectURL(localPreview)
    }
  }, [localPreview])

  const validateFile = useCallback(
    (file: File): string | null => {
      if (file.size > MAX_PROFILE_PICTURE_SIZE) {
        return messages.fileTooLarge(file.name)
      }
      if (!ACCEPTED_IMAGE_TYPES.includes(file.type)) {
        return messages.unsupportedFormat(file.name)
      }
      return null
    },
    [messages]
  )

  const handleThumbnailClick = useCallback(() => {
    fileInputRef.current?.click()
  }, [])

  const uploadFileToServer = useCallback(
    async (file: File): Promise<string> => {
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

        if (presignedResponse.ok) {
          const presignedData = await presignedResponse.json()

          if (presignedData.storageProvider === 'vercel') {
            await uploadToVercelBlob(presignedData.fileInfo.key, file, {
              access: presignedData.blobAccess || 'private',
              handleUploadUrl: '/api/files/vercel/client-upload?type=profile-pictures',
              clientPayload: JSON.stringify({
                clientUploadAuthorization: presignedData.clientUploadAuthorization,
                contentType: file.type,
                fileName: file.name,
                fileSize: file.size,
                pathname: presignedData.fileInfo.key,
              }),
              contentType: file.type,
              multipart: file.size > 8 * 1024 * 1024,
            })

            const publicUrl = presignedData.fileInfo.path
            logger.info(
              `Profile picture uploaded successfully via Vercel client upload: ${publicUrl}`
            )
            return publicUrl
          }

          if (presignedData.directUploadSupported && presignedData.presignedUrl) {
            const uploadHeaders: Record<string, string> = {
              'Content-Type': file.type,
            }

            if (presignedData.uploadHeaders) {
              Object.assign(uploadHeaders, presignedData.uploadHeaders)
            }

            const uploadResponse = await fetch(presignedData.presignedUrl, {
              method: 'PUT',
              body: file,
              headers: uploadHeaders,
            })

            logger.info(`Upload response status: ${uploadResponse.status}`)

            if (!uploadResponse.ok) {
              const responseText = await uploadResponse.text()
              logger.error(`Direct upload failed: ${uploadResponse.status} - ${responseText}`)
              throw new Error(`Direct upload failed: ${uploadResponse.status} - ${responseText}`)
            }

            const publicUrl = presignedData.fileInfo.path
            logger.info(`Profile picture uploaded successfully via direct upload: ${publicUrl}`)
            return publicUrl
          }
        }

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
        const publicUrl = data.path
        logger.info(`Profile picture uploaded successfully via server upload: ${publicUrl}`)
        return publicUrl
      } catch (error) {
        logger.error('Failed to upload profile picture', error)
        throw new Error(messages.uploadFailed)
      }
    },
    [messages.uploadFailed]
  )

  const handleFileChange = useCallback(
    async (event: React.ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0]
      if (file) {
        const validationError = validateFile(file)
        if (validationError) {
          onError?.(validationError)
          return
        }

        setLocalPreview(URL.createObjectURL(file))
        setIsUploading(true)
        try {
          const serverUrl = await uploadFileToServer(file)
          await onUpload?.(serverUrl)
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : messages.uploadFailed
          onError?.(errorMessage)
        } finally {
          setLocalPreview(null)
          setIsUploading(false)
        }
      }
    },
    [onUpload, onError, uploadFileToServer, validateFile]
  )

  return {
    previewUrl: localPreview || currentImage || null,
    fileInputRef,
    handleThumbnailClick,
    handleFileChange,
    isUploading,
  }
}
