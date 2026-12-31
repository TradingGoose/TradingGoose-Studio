/**
 * Workspace file storage system
 * Files uploaded at workspace level persist indefinitely and are accessible across all workflows
 */

import { db } from '@tradinggoose/db'
import { idempotencyKey, workspaceFile } from '@tradinggoose/db/schema'
import { and, eq } from 'drizzle-orm'
import { checkStorageQuota, lockStorageWorkspace } from '@/lib/billing/storage'
import { fileDeletionNamespace } from '@/lib/idempotency/cleanup'
import { createLogger } from '@/lib/logs/console/logger'
import { checkWorkspaceAccess } from '@/lib/permissions/utils'
import { deleteFile, uploadFile } from '@/lib/uploads/core/storage-service'
import {
  assertStorageReferenceAccess,
  extractStorageKey,
  isWorkspaceFileKey,
  StorageAccessError,
} from '@/lib/uploads/utils/file-utils'
import type { UserFile } from '@/executor/types'

const logger = createLogger('WorkspaceFileStorage')

export interface WorkspaceFileRecord {
  id: string
  workspaceId: string
  name: string
  key: string
  path: string // Full serve path including storage type
  url?: string // Presigned URL for external access (optional, regenerated as needed)
  size: number
  type: string
  uploadedBy: string
  uploadedAt: Date
}

/**
 * Generate workspace-scoped storage key
 * Pattern: {workspaceId}/{timestamp}-{filename}
 */
export function generateWorkspaceFileKey(workspaceId: string, fileName: string): string {
  const timestamp = Date.now()
  const random = Math.random().toString(36).substring(2, 9)
  const safeFileName = fileName.replace(/\s+/g, '-').replace(/[^a-zA-Z0-9.-]/g, '_')
  return `${workspaceId}/${timestamp}-${random}-${safeFileName}`
}

/**
 * Upload a file to workspace-scoped storage
 */
export async function uploadWorkspaceFile(
  workspaceId: string,
  userId: string,
  fileBuffer: Buffer,
  fileName: string,
  contentType: string
): Promise<UserFile> {
  logger.info(`Uploading workspace file: ${fileName} for workspace ${workspaceId}`)

  const exists = await fileExistsInWorkspace(workspaceId, fileName)
  if (exists) {
    throw new Error(`A file named "${fileName}" already exists in this workspace`)
  }

  const quotaCheck = await checkStorageQuota(userId, fileBuffer.length, workspaceId)

  if (!quotaCheck.allowed) {
    throw new Error(quotaCheck.error || 'Storage limit exceeded')
  }

  const storageKey = generateWorkspaceFileKey(workspaceId, fileName)
  const fileId = `wf_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`

  try {
    logger.info(`Generated storage key: ${storageKey}`)

    const uploadResult = await uploadFile({
      file: fileBuffer,
      fileName: storageKey, // Use the full storageKey as fileName
      contentType,
      context: 'workspace',
      preserveKey: true, // Don't add timestamp prefix
      customKey: storageKey, // Explicitly set the key
    })

    logger.info(`Upload returned key: ${uploadResult.key}`)

    try {
      await db.transaction(async (tx) => {
        const track = await lockStorageWorkspace(tx, workspaceId)
        await tx.insert(workspaceFile).values({
          id: fileId,
          workspaceId,
          name: fileName,
          key: uploadResult.key,
          size: fileBuffer.length,
          type: contentType,
          uploadedBy: userId,
          uploadedAt: new Date(),
        })
        await track(fileBuffer.length)
      })
    } catch (error) {
      // A lost commit acknowledgement must not remove a published file.
      const [stored] = await db
        .select({ id: workspaceFile.id })
        .from(workspaceFile)
        .where(eq(workspaceFile.key, uploadResult.key))
        .limit(1)
      if (!stored) await deleteFile({ key: uploadResult.key, context: 'workspace' })
      throw error
    }

    const { getServePathPrefix } = await import('@/lib/uploads')
    const authorizedPath = `${getServePathPrefix()}${encodeURIComponent(uploadResult.key)}?${new URLSearchParams({ context: 'workspace', workspaceId, fileId })}`

    return {
      id: fileId,
      name: fileName,
      size: fileBuffer.length,
      type: contentType,
      url: authorizedPath,
      key: uploadResult.key,
      uploadedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString(), // 1 year
      context: 'workspace',
    }
  } catch (error) {
    logger.error(`Failed to upload workspace file ${fileName}:`, error)
    throw new Error(
      `Failed to upload file: ${error instanceof Error ? error.message : 'Unknown error'}`
    )
  }
}

/**
 * Check if a file with the same name already exists in workspace
 */
export async function fileExistsInWorkspace(
  workspaceId: string,
  fileName: string
): Promise<boolean> {
  try {
    const existing = await db
      .select()
      .from(workspaceFile)
      .where(and(eq(workspaceFile.workspaceId, workspaceId), eq(workspaceFile.name, fileName)))
      .limit(1)

    return existing.length > 0
  } catch (error) {
    logger.error(`Failed to check file existence for ${fileName}:`, error)
    return false
  }
}

/**
 * List all files for a workspace
 */
export async function listWorkspaceFiles(workspaceId: string): Promise<WorkspaceFileRecord[]> {
  try {
    const files = await db
      .select()
      .from(workspaceFile)
      .where(eq(workspaceFile.workspaceId, workspaceId))
      .orderBy(workspaceFile.uploadedAt)

    const { getServePathPrefix } = await import('@/lib/uploads')
    const pathPrefix = getServePathPrefix()

    return files.map((file) => ({
      ...file,
      path: `${pathPrefix}${encodeURIComponent(file.key)}?${new URLSearchParams({ context: 'workspace', workspaceId, fileId: file.id })}`,
    }))
  } catch (error) {
    logger.error(`Failed to list workspace files for ${workspaceId}:`, error)
    throw error
  }
}

/**
 * Get a specific workspace file
 */
export async function getWorkspaceFile(
  workspaceId: string,
  fileId: string
): Promise<WorkspaceFileRecord | null> {
  try {
    const files = await db
      .select()
      .from(workspaceFile)
      .where(and(eq(workspaceFile.id, fileId), eq(workspaceFile.workspaceId, workspaceId)))
      .limit(1)

    if (files.length === 0) return null

    const { getServePathPrefix } = await import('@/lib/uploads')
    const pathPrefix = getServePathPrefix()

    return {
      ...files[0],
      path: `${pathPrefix}${encodeURIComponent(files[0].key)}?${new URLSearchParams({ context: 'workspace', workspaceId, fileId: files[0].id })}`,
    }
  } catch (error) {
    logger.error(`Failed to get workspace file ${fileId}:`, error)
    return null
  }
}

const fileDeletion = (key: string) =>
  and(eq(idempotencyKey.namespace, fileDeletionNamespace), eq(idempotencyKey.key, key))

export async function finishWorkspaceFileDeletion({
  key,
  result,
}: Pick<typeof idempotencyKey.$inferSelect, 'key' | 'result'>) {
  await deleteFile({ key: result as string, context: 'workspace' })
  await db.delete(idempotencyKey).where(fileDeletion(key))
}

export async function deleteWorkspaceFile(
  workspaceId: string,
  fileId: string,
  actorUserId: string
): Promise<void> {
  if (!actorUserId || !(await checkWorkspaceAccess(workspaceId, actorUserId)).canWrite)
    throw new StorageAccessError()
  const key = JSON.stringify([workspaceId, fileId])
  const receipt = await db.transaction(async (tx) => {
    const track = await lockStorageWorkspace(tx, workspaceId)
    const [deleted] = await tx
      .delete(workspaceFile)
      .where(and(eq(workspaceFile.id, fileId), eq(workspaceFile.workspaceId, workspaceId)))
      .returning({
        id: workspaceFile.id,
        workspaceId: workspaceFile.workspaceId,
        size: workspaceFile.size,
        key: workspaceFile.key,
      })
    if (!deleted) {
      const [pending] = await tx.select().from(idempotencyKey).where(fileDeletion(key))
      if (!pending) throw new StorageAccessError()
      return pending
    }
    if (deleted.workspaceId !== workspaceId || deleted.id !== fileId) throw new StorageAccessError()
    await track(-deleted.size)
    // Keep the authoritative object key through commit and any provider retry.
    const pending = { key, namespace: fileDeletionNamespace, result: deleted.key }
    await tx.insert(idempotencyKey).values(pending)
    return pending
  })
  await finishWorkspaceFileDeletion(receipt)
}

/** A file's stored row owns its workspace; request contexts and URL locators grant no access. */
export async function resolveAuthorizedWorkspaceFileReference(
  reference: string,
  actorUserId: string | undefined
): Promise<WorkspaceFileRecord | null> {
  assertStorageReferenceAccess(reference)
  const url =
    /^https?:\/\//i.test(reference) || reference.startsWith('/api/files/serve/')
      ? new URL(reference, 'https://storage-reference.invalid')
      : null
  const key = extractStorageKey(reference)
  if (/^https?:/i.test(key)) return null
  const [file] = await db.select().from(workspaceFile).where(eq(workspaceFile.key, key)).limit(1)
  if (!file) {
    if (isWorkspaceFileKey(key) || url?.searchParams.get('context') === 'workspace')
      throw new StorageAccessError()
    return null
  }
  if (!actorUserId || !(await checkWorkspaceAccess(file.workspaceId, actorUserId)).hasAccess)
    throw new StorageAccessError()
  if (
    (url?.searchParams.has('workspaceId') &&
      url.searchParams.get('workspaceId') !== file.workspaceId) ||
    (url?.searchParams.has('fileId') && url.searchParams.get('fileId') !== file.id)
  )
    throw new StorageAccessError()
  return { ...file, path: reference }
}
