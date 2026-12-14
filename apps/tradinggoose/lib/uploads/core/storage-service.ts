import { validateDownloadUrl } from '@ai-sdk/provider-utils'
import { createLogger } from '@/lib/logs/console/logger'
import {
  buildProfilePictureKey,
  getUploadStorageContext,
} from '@/lib/uploads/contexts/profile-pictures'
import { USE_AZURE_STORAGE, USE_S3_STORAGE, USE_VERCEL_STORAGE } from '@/lib/uploads/core/setup'
import { StorageAccessError, sanitizeFileKey } from '@/lib/uploads/utils/file-utils'
import { getBaseUrl } from '@/lib/urls/utils'
import { getStorageConfig, type StorageContext } from './config-resolver'
import type { FileInfo } from './storage-client'

const logger = createLogger('StorageService')

function createVercelConfig(config: { token?: string; access?: 'public' | 'private' }): {
  token: string
  access: 'public' | 'private'
} {
  if (!config.token) {
    throw new Error('Vercel Blob configuration missing token')
  }

  return {
    token: config.token,
    access: config.access || 'private',
  }
}

export interface UploadFileOptions {
  file: Buffer
  fileName: string
  contentType: string
  context: StorageContext
  preserveKey?: boolean // Skip timestamp prefix (for workspace/execution files)
  customKey?: string // Provide exact key to use (overrides fileName)
  metadata?: Record<string, string>
}

export interface DownloadFileOptions {
  key: string
  context?: StorageContext
  maxBytes?: number
}

export interface DeleteFileOptions {
  key: string
  context?: StorageContext
}

export interface GeneratePresignedUrlOptions {
  fileName: string
  contentType: string
  fileSize: number
  context: StorageContext
  userId?: string
  expirationSeconds?: number
  metadata?: Record<string, string>
}

export interface PresignedUrlResponse {
  url: string
  key: string
  uploadHeaders?: Record<string, string>
}

/**
 * Upload a file to the configured storage provider with context-aware configuration
 */
export async function uploadFile(options: UploadFileOptions): Promise<FileInfo> {
  const { file, fileName, contentType, context, preserveKey, customKey, metadata } = options

  logger.info(`Uploading file to ${context} storage: ${fileName}`)

  const config = getStorageConfig(context)

  const keyToUse = customKey || fileName

  if (USE_AZURE_STORAGE) {
    const { uploadToAzure } = await import('../providers/azure/azure-client')
    const azureConfig = {
      containerName: config.containerName!,
      accountName: config.accountName!,
      accountKey: config.accountKey,
      connectionString: config.connectionString,
    }

    return uploadToAzure(file, keyToUse, contentType, azureConfig, file.length, preserveKey)
  }

  if (USE_VERCEL_STORAGE) {
    const { uploadToVercel } = await import('../providers/vercel/vercel-client')
    const fileInfo = await uploadToVercel(
      file,
      keyToUse,
      contentType,
      createVercelConfig(config),
      file.length,
      preserveKey
    )

    return {
      ...fileInfo,
      path: `/api/files/serve/vercel/${encodeURIComponent(fileInfo.key)}?context=${encodeURIComponent(context)}`,
    }
  }

  if (USE_S3_STORAGE) {
    const { uploadToS3 } = await import('../providers/s3/s3-client')
    const s3Config = {
      bucket: config.bucket!,
      region: config.region!,
    }

    return uploadToS3(file, keyToUse, contentType, s3Config, file.length, preserveKey)
  }

  logger.info('Using local file storage')
  const { mkdir, writeFile } = await import('fs/promises')
  const { dirname, join } = await import('path')
  const { v4: uuidv4 } = await import('uuid')
  const { UPLOAD_DIR_SERVER } = await import('./setup.server')

  const safeKey = preserveKey
    ? sanitizeFileKey(keyToUse)
    : keyToUse.replace(/[^a-zA-Z0-9.-]/g, '_').replace(/\.\./g, '')
  const uniqueKey = preserveKey ? safeKey : `${uuidv4()}-${safeKey}`
  const filePath = join(UPLOAD_DIR_SERVER, uniqueKey)

  try {
    await mkdir(dirname(filePath), { recursive: true })
    await writeFile(filePath, file)
  } catch (error) {
    logger.error(`Failed to write file to local storage: ${fileName}`, error)
    throw new Error(
      `Failed to write file to local storage: ${error instanceof Error ? error.message : 'Unknown error'}`
    )
  }

  return {
    path: `/api/files/serve/${uniqueKey}`,
    key: uniqueKey,
    name: fileName,
    size: file.length,
    type: contentType,
  }
}

export async function getProfileImageSize(key: string) {
  const config = getStorageConfig(getUploadStorageContext('profile-pictures'))
  if (USE_AZURE_STORAGE) {
    const { getAzureServiceClient } = await import('../providers/azure/azure-client')
    const container = getAzureServiceClient().getContainerClient(config.containerName!)
    return (await container.getBlockBlobClient(key).getProperties()).contentLength
  }
  if (USE_VERCEL_STORAGE) {
    const { head } = await import('@vercel/blob')
    return (await head(key, { token: createVercelConfig(config).token })).size
  }
  if (USE_S3_STORAGE) {
    const { HeadObjectCommand } = await import('@aws-sdk/client-s3')
    const { getS3Client } = await import('../providers/s3/s3-client')
    const command = new HeadObjectCommand({ Bucket: config.bucket, Key: key })
    return (await getS3Client().send(command)).ContentLength
  }
  const { stat } = await import('fs/promises')
  const { join } = await import('path')
  const { UPLOAD_DIR_SERVER } = await import('./setup.server')
  const file = await stat(join(UPLOAD_DIR_SERVER, key))
  return file.isFile() ? file.size : undefined
}

/**
 * Download a file from the configured storage provider
 */
export async function downloadFile(options: DownloadFileOptions): Promise<Buffer> {
  const { key, context, maxBytes } = options

  logger.info(`Downloading file: ${key}${context ? ` (context: ${context})` : ''}`)

  if (context) {
    const config = getStorageConfig(context)

    if (USE_AZURE_STORAGE) {
      const { downloadFromAzure } = await import('../providers/azure/azure-client')
      const azureConfig = {
        containerName: config.containerName!,
        accountName: config.accountName!,
        accountKey: config.accountKey,
        connectionString: config.connectionString,
      }
      return downloadFromAzure(key, azureConfig, maxBytes)
    }

    if (USE_VERCEL_STORAGE) {
      const { downloadFromVercel } = await import('../providers/vercel/vercel-client')
      return downloadFromVercel(key, createVercelConfig(config), maxBytes)
    }

    if (USE_S3_STORAGE) {
      const { downloadFromS3 } = await import('../providers/s3/s3-client')
      const s3Config = {
        bucket: config.bucket!,
        region: config.region!,
      }
      return downloadFromS3(key, s3Config, maxBytes)
    }
  }

  const { downloadFile: defaultDownload } = await import('./storage-client')
  return defaultDownload(key, maxBytes)
}

/**
 * Delete a file from the configured storage provider
 */
export async function deleteFile(options: DeleteFileOptions): Promise<void> {
  const { key, context } = options

  logger.info(`Deleting file: ${key}${context ? ` (context: ${context})` : ''}`)

  if (context) {
    const config = getStorageConfig(context)

    if (USE_AZURE_STORAGE) {
      const { deleteFromAzure } = await import('../providers/azure/azure-client')
      const azureConfig = {
        containerName: config.containerName!,
        accountName: config.accountName!,
        accountKey: config.accountKey,
        connectionString: config.connectionString,
      }
      return deleteFromAzure(key, azureConfig)
    }

    if (USE_VERCEL_STORAGE) {
      const { deleteFromVercel } = await import('../providers/vercel/vercel-client')
      return deleteFromVercel(key, createVercelConfig(config))
    }

    if (USE_S3_STORAGE) {
      const { deleteFromS3 } = await import('../providers/s3/s3-client')
      const s3Config = {
        bucket: config.bucket!,
        region: config.region!,
      }
      return deleteFromS3(key, s3Config)
    }
  }

  const { deleteFile: defaultDelete } = await import('./storage-client')
  return defaultDelete(key)
}

/**
 * Generate a presigned URL for direct file upload
 */
export async function generatePresignedUploadUrl(
  options: GeneratePresignedUrlOptions
): Promise<PresignedUrlResponse> {
  const {
    fileName,
    contentType,
    fileSize,
    context,
    userId,
    expirationSeconds = 3600,
    metadata = {},
  } = options

  logger.info(`Generating presigned upload URL for ${context}: ${fileName}`)

  const allMetadata = {
    ...metadata,
    originalname: fileName,
    uploadedat: new Date().toISOString(),
    purpose: context,
    ...(userId && { userid: userId }),
  }

  const config = getStorageConfig(getUploadStorageContext(context))

  let key: string
  if (context === 'profile-pictures') {
    if (!userId) throw new Error('Profile uploads require a user ID')
    key = buildProfilePictureKey(userId, contentType)
  } else {
    const timestamp = Date.now()
    const uniqueId = Math.random().toString(36).substring(2, 9)
    const safeFileName = fileName.replace(/[^a-zA-Z0-9.-]/g, '_')
    key = `${timestamp}-${uniqueId}-${safeFileName}`
  }

  if (USE_S3_STORAGE) {
    return generateS3PresignedUrl(
      key,
      contentType,
      fileSize,
      allMetadata,
      config,
      expirationSeconds
    )
  }

  if (USE_AZURE_STORAGE) {
    return generateAzurePresignedUrl(key, contentType, allMetadata, config, expirationSeconds)
  }

  if (USE_VERCEL_STORAGE) {
    return {
      url: '',
      key,
    }
  }

  throw new Error('Cloud storage not configured. Cannot generate presigned URL for local storage.')
}

/**
 * Generate presigned URL for S3
 */
async function generateS3PresignedUrl(
  key: string,
  contentType: string,
  fileSize: number,
  metadata: Record<string, string>,
  config: { bucket?: string; region?: string },
  expirationSeconds: number
): Promise<PresignedUrlResponse> {
  const { getS3Client, sanitizeFilenameForMetadata } = await import('../providers/s3/s3-client')
  const { PutObjectCommand } = await import('@aws-sdk/client-s3')
  const { getSignedUrl } = await import('@aws-sdk/s3-request-presigner')

  if (!config.bucket || !config.region) {
    throw new Error('S3 configuration missing bucket or region')
  }

  const sanitizedMetadata: Record<string, string> = {}
  for (const [key, value] of Object.entries(metadata)) {
    if (key === 'originalname') {
      sanitizedMetadata[key] = sanitizeFilenameForMetadata(value)
    } else {
      sanitizedMetadata[key] = value
    }
  }

  const command = new PutObjectCommand({
    Bucket: config.bucket,
    Key: key,
    ContentType: contentType,
    ContentLength: fileSize,
    Metadata: sanitizedMetadata,
  })

  const presignedUrl = await getSignedUrl(getS3Client(), command, { expiresIn: expirationSeconds })

  return {
    url: presignedUrl,
    key,
  }
}

/**
 * Generate presigned URL for Azure
 */
async function generateAzurePresignedUrl(
  key: string,
  contentType: string,
  metadata: Record<string, string>,
  config: { containerName?: string },
  expirationSeconds: number
): Promise<PresignedUrlResponse> {
  const { getAzureServiceClient } = await import('../providers/azure/azure-client')
  const { BlobSASPermissions, StorageSharedKeyCredential } = await import('@azure/storage-blob')

  if (!config.containerName) {
    throw new Error('Azure configuration missing container name')
  }

  const azureServiceClient = getAzureServiceClient()
  const containerClient = azureServiceClient.getContainerClient(config.containerName)
  const blobClient = containerClient.getBlockBlobClient(key)
  if (!(blobClient.credential instanceof StorageSharedKeyCredential)) return { url: '', key }

  const startsOn = new Date()
  const expiresOn = new Date(startsOn.getTime() + expirationSeconds * 1000)

  return {
    url: await blobClient.generateSasUrl({
      permissions: BlobSASPermissions.parse('w'),
      startsOn,
      expiresOn,
    }),
    key,
    uploadHeaders: {
      'x-ms-blob-type': 'BlockBlob',
      'x-ms-blob-content-type': contentType,
      ...Object.entries(metadata).reduce(
        (acc, [k, v]) => {
          acc[`x-ms-meta-${k}`] = encodeURIComponent(v)
          return acc
        },
        {} as Record<string, string>
      ),
    },
  }
}

/**
 * Generate a presigned URL for downloading/accessing an existing file
 */
export async function generatePresignedDownloadUrl(
  key: string,
  context: StorageContext,
  expirationSeconds = 3600,
  actorUserId?: string
): Promise<string> {
  logger.info(`Generating presigned download URL for ${context}: ${key}`)

  const config = getStorageConfig(context)

  if (USE_S3_STORAGE) {
    const { getPresignedUrlWithConfig } = await import('../providers/s3/s3-client')
    return getPresignedUrlWithConfig(
      key,
      {
        bucket: config.bucket!,
        region: config.region!,
      },
      expirationSeconds
    )
  }

  if (USE_AZURE_STORAGE) {
    const { getPresignedUrlWithConfig } = await import('../providers/azure/azure-client')
    return getPresignedUrlWithConfig(
      key,
      {
        containerName: config.containerName!,
        accountName: config.accountName!,
        accountKey: config.accountKey,
        connectionString: config.connectionString,
      },
      expirationSeconds
    )
  }

  if (USE_VERCEL_STORAGE) {
    const { getDownloadUrlWithConfig } = await import('../providers/vercel/vercel-client')
    return getDownloadUrlWithConfig(
      key,
      createVercelConfig(config),
      expirationSeconds,
      context,
      actorUserId
    )
  }

  return `/api/files/serve/${encodeURIComponent(key)}`
}

/* External services fetch Vercel files from Studio, unlike direct provider URLs. */
export function generateExternalDownloadUrl(
  key: string,
  context: StorageContext,
  expirationSeconds: number,
  actorUserId?: string
) {
  if (USE_VERCEL_STORAGE) {
    try {
      const origin = getBaseUrl()
      validateDownloadUrl(origin)
      if (!origin.startsWith('https://')) throw new Error('HTTPS required')
    } catch (cause) {
      throw new Error('External file delivery requires a public HTTPS NEXT_PUBLIC_APP_URL', {
        cause,
      })
    }
  }
  return generatePresignedDownloadUrl(key, context, expirationSeconds, actorUserId).catch(
    (cause) => {
      if (context === 'workspace' || cause instanceof StorageAccessError) throw cause
      throw new Error('Failed to generate file access URL', { cause })
    }
  )
}

/**
 * Check if cloud storage is available
 */
export function hasCloudStorage(): boolean {
  return USE_AZURE_STORAGE || USE_S3_STORAGE || USE_VERCEL_STORAGE
}
