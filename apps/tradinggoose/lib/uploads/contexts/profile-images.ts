import { AsyncLocalStorage } from 'node:async_hooks'
import { tryGetCurrentAuthEndpointContext } from '@better-auth/core/context'
import { db } from '@tradinggoose/db'
import { organization, user } from '@tradinggoose/db/schema'
import { APIError } from 'better-auth/api'
import type { OrganizationOptions } from 'better-auth/plugins/organization'
import { eq, sql } from 'drizzle-orm'
import { createLogger } from '@/lib/logs/console/logger'
import { getStorageProvider } from '@/lib/uploads/core/setup'
import { getServePathPrefix } from '@/lib/uploads/core/storage-client'
import { deleteFile, downloadFile } from '@/lib/uploads/core/storage-service'
import { verifyUploadToken } from '@/lib/uploads/core/upload-token'
import { assertStorageReferenceAccess, extractStorageKey } from '@/lib/uploads/utils/file-utils'
import { getBaseUrl } from '@/lib/urls/utils'

const logger = createLogger('ProfileImages')
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
export const profileImageWrite = new AsyncLocalStorage<{
  tx: Transaction
  previousLogo?: string | null
}>()

export function profileImagePath(key: string) {
  return `${getServePathPrefix()}${encodeURIComponent(key)}?context=profile-pictures`
}

function profileKey(image?: string | null) {
  if (!image?.includes('/api/files/serve/')) return
  const origin = getBaseUrl()
  const url = new URL(image, origin)
  if (url.origin !== origin || !url.pathname.startsWith('/api/files/serve/')) return
  assertStorageReferenceAccess(image, 'profile-pictures')
  const prefix = getServePathPrefix()
  const key = extractStorageKey(url.pathname)
  const context = url.searchParams.get('context')
  if (
    !key ||
    key.includes('/') ||
    !url.pathname.startsWith(prefix) ||
    url.pathname.slice(prefix.length).includes('/') ||
    (context !== null && context !== 'profile-pictures')
  )
    throw new APIError('FORBIDDEN', { message: 'Invalid profile image' })
  return key
}

function lockImage(tx: Transaction, key: string) {
  return tx.execute(sql`select pg_advisory_xact_lock(1910620203, hashtext(${key}))`)
}

export async function assertProfileImageUpload(
  image: string | null | undefined,
  previous: string | null | undefined,
  userId: string,
  headers: Headers | undefined,
  tx = profileImageWrite.getStore()?.tx
) {
  const key = profileKey(image)
  if (!key || image === previous) return
  const receipt = await verifyUploadToken(headers?.get('x-profile-upload') ?? '', {
    allowExpired: true,
  })
  if (
    !tx ||
    !receipt ||
    receipt.userId !== userId ||
    receipt.provider !== getStorageProvider() ||
    receipt.context !== 'profile-pictures' ||
    key !== receipt.pathname
  ) {
    throw new APIError('FORBIDDEN', { message: 'Upload this image before using it in a profile' })
  }
  await lockImage(tx, key)
  // Cleanup can win the lock before a valid receipt is submitted.
  await downloadFile({ key, context: 'profile-pictures' }).catch(() => {
    throw new APIError('CONFLICT', { message: 'Upload the profile image again' })
  })
}

export async function prepareUserImage(
  tx: Transaction,
  userId: string,
  image: string | null | undefined,
  headers: Headers | undefined
) {
  if (image === undefined) return
  const [previous] = await tx
    .select({ image: user.image })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1)
    .for('no key update')
  await assertProfileImageUpload(image, previous?.image, userId, headers, tx)
  return previous?.image
}

export async function validateNativeProfileImage({ image }: { image?: string | null }) {
  if (!profileKey(image)) return
  const ctx = tryGetCurrentAuthEndpointContext()
  const tx = profileImageWrite.getStore()?.tx
  const userId = ctx?.context.session?.user.id
  if (!tx || !userId) throw new APIError('FORBIDDEN', { message: 'Invalid profile image' })
  await prepareUserImage(tx, userId, image, ctx?.headers)
}

export function organizationProfileImageHooks(): NonNullable<
  OrganizationOptions['organizationHooks']
> {
  const validate = ({
    organization,
    user,
  }: {
    organization: { logo?: string | null }
    user: { id: string }
  }) =>
    assertProfileImageUpload(
      organization.logo,
      profileImageWrite.getStore()?.previousLogo,
      user.id,
      tryGetCurrentAuthEndpointContext()?.headers
    )
  return { beforeCreateOrganization: validate, beforeUpdateOrganization: validate }
}

export async function removeUnusedProfileImage(image: string | null | undefined) {
  try {
    const key = profileKey(image)
    if (!key) return
    await db.transaction(async (tx) => {
      await lockImage(tx, key)
      for (const column of [user.image, organization.logo]) {
        const rows = await tx
          .select({ image: column })
          .from(column.table)
          .where(
            sql`strpos(${column}, '/api/files/serve/') > 0 and (strpos(${column}, ${key}) > 0 or strpos(${column}, '%') > 0)`
          )
        if (rows.some(({ image }) => image && extractStorageKey(image) === key)) return
      }
      await deleteFile({ key, context: 'profile-pictures' })
    })
  } catch (error) {
    logger.warn('Unable to clean up an unused profile image', { image, error })
  }
}
