import { db } from '@tradinggoose/db'
import { workspaceFile } from '@tradinggoose/db/schema'
import { and, eq } from 'drizzle-orm'
import {
  changeFileStorage,
  checkStorageQuota,
  deleteWorkspaceFiles,
  lockStorageWorkspace,
} from '@/lib/billing/storage'
import { stageWorkspaceFileDeletions } from '@/lib/idempotency/cleanup'
import { checkWorkspaceAccess } from '@/lib/permissions/utils'
import { getServePathPrefix } from '@/lib/uploads/core/storage-client'
import { uploadFile } from '@/lib/uploads/core/storage-service'
import {
  assertStorageReferenceAccess,
  extractStorageKey,
  isWorkspaceFileKey,
  StorageAccessError,
} from '@/lib/uploads/utils/file-utils'
import type { UserFile } from '@/executor/types'

export type WorkspaceFileRecord = typeof workspaceFile.$inferSelect & { path: string; url?: string }

function workspaceFilePath(workspaceId: string, fileId: string, key: string) {
  const query = new URLSearchParams({ context: 'workspace', workspaceId, fileId })
  return `${getServePathPrefix()}${encodeURIComponent(key)}?${query}`
}

export function generateWorkspaceFileKey(workspaceId: string, fileName: string): string {
  const timestamp = Date.now()
  const random = Math.random().toString(36).substring(2, 9)
  const safeFileName = fileName.replace(/\s+/g, '-').replace(/[^a-zA-Z0-9.-]/g, '_')
  return `${workspaceId}/${timestamp}-${random}-${safeFileName}`
}

export async function uploadWorkspaceFile(
  workspaceId: string,
  userId: string,
  fileBuffer: Buffer,
  fileName: string,
  contentType: string
): Promise<UserFile> {
  const exists = await fileExistsInWorkspace(workspaceId, fileName)
  if (exists) {
    throw new Error(`A file named "${fileName}" already exists in this workspace`)
  }

  await checkStorageQuota(workspaceId, fileBuffer.length)
  const storageKey = generateWorkspaceFileKey(workspaceId, fileName)
  const fileId = `wf_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`

  const { key } = await uploadFile({
    file: fileBuffer,
    fileName: storageKey,
    contentType,
    context: 'workspace',
    preserveKey: true,
    customKey: storageKey,
  })
  const file = { id: fileId, key, name: fileName, size: fileBuffer.length, type: contentType }
  const uploadedAt = new Date()
  try {
    await db.transaction(async (tx) => {
      const payer = await lockStorageWorkspace(tx, workspaceId, userId)
      await changeFileStorage(tx, payer, file.size)
      await tx
        .insert(workspaceFile)
        .values({ ...file, workspaceId, uploadedBy: userId, uploadedAt })
    })
  } catch (error) {
    // A lost commit acknowledgement must never remove a saved upload.
    const cleanup = await db.transaction(async (tx) => {
      const [saved] = await tx
        .select({ id: workspaceFile.id })
        .from(workspaceFile)
        .where(eq(workspaceFile.key, key))
      if (!saved) return stageWorkspaceFileDeletions(tx, workspaceId, [file], { fileId })
    })
    await cleanup?.()
    throw error
  }

  return {
    ...file,
    url: workspaceFilePath(workspaceId, fileId, key),
    uploadedAt: uploadedAt.toISOString(),
    expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString(), // 1 year
    context: 'workspace',
  }
}

export async function fileExistsInWorkspace(
  workspaceId: string,
  fileName: string
): Promise<boolean> {
  const [existing] = await db
    .select({ id: workspaceFile.id })
    .from(workspaceFile)
    .where(and(eq(workspaceFile.workspaceId, workspaceId), eq(workspaceFile.name, fileName)))
    .limit(1)
  return !!existing
}

export async function listWorkspaceFiles(workspaceId: string): Promise<WorkspaceFileRecord[]> {
  const files = await db
    .select()
    .from(workspaceFile)
    .where(eq(workspaceFile.workspaceId, workspaceId))
    .orderBy(workspaceFile.uploadedAt)
  return files.map((file) => ({ ...file, path: workspaceFilePath(workspaceId, file.id, file.key) }))
}

export async function getWorkspaceFile(
  workspaceId: string,
  fileId: string
): Promise<WorkspaceFileRecord | null> {
  const [file] = await db
    .select()
    .from(workspaceFile)
    .where(and(eq(workspaceFile.id, fileId), eq(workspaceFile.workspaceId, workspaceId)))
    .limit(1)
  return file ? { ...file, path: workspaceFilePath(workspaceId, file.id, file.key) } : null
}

export async function deleteWorkspaceFile(
  workspaceId: string,
  fileId: string,
  actorUserId: string
): Promise<void> {
  const cleanup = await db.transaction(async (tx) => {
    const payer = await lockStorageWorkspace(tx, workspaceId, actorUserId)
    return deleteWorkspaceFiles(tx, workspaceId, payer, { fileId })
  })
  await cleanup()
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
