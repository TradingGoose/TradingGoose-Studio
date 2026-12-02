import { AsyncLocalStorage } from 'node:async_hooks'
import { tryGetCurrentAuthEndpointContext } from '@better-auth/core/context'
import { db } from '@tradinggoose/db'
import { organization, user } from '@tradinggoose/db/schema'
import { APIError } from 'better-auth/api'
import type { OrganizationOptions } from 'better-auth/plugins/organization'
import { eq, sql } from 'drizzle-orm'
import { createLogger } from '@/lib/logs/console/logger'
import {
  getUploadStorageContext,
  profilePictureOwner,
} from '@/lib/uploads/contexts/profile-pictures'
import { getStorageProvider } from '@/lib/uploads/core/setup'
import { getServePathPrefix } from '@/lib/uploads/core/storage-client'
import { deleteFile, getProfileImageSize } from '@/lib/uploads/core/storage-service'
import { verifyUploadToken } from '@/lib/uploads/core/upload-token'
import { assertStorageReferenceAccess, StorageAccessError } from '@/lib/uploads/utils/file-utils'
import { MAX_PROFILE_PICTURE_SIZE } from '@/lib/uploads/utils/validation'
import { getBaseUrl } from '@/lib/urls/utils'

const logger = createLogger('ProfileImages')
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
export const profileImageWrite = new AsyncLocalStorage<{
  tx: Transaction
  previousLogo?: string | null
}>()

const profileStorage = getUploadStorageContext('profile-pictures')

export function profileImagePath(key: string) {
  return `${getServePathPrefix()}${encodeURIComponent(key)}?context=${profileStorage}`
}

function profileKey(image?: string | null) {
  if (image === undefined || image === null) return
  if (typeof image !== 'string')
    throw new APIError('BAD_REQUEST', { message: 'Invalid profile image' })
  const origin = getBaseUrl()
  try {
    const url = new URL(image, origin)
    // Match Next.js redirects before decoding the object key.
    const pathname = url.pathname.replace(/\/{2,}/g, '/')
    if (url.origin !== origin || !pathname.startsWith('/api/files/serve/')) return
    const prefix = getServePathPrefix()
    const context = url.searchParams.get('context')
    const key = decodeURIComponent(pathname.slice(prefix.length).replace(/\/$/, ''))
    assertStorageReferenceAccess(key, profileStorage)
    if (
      !pathname.startsWith(prefix) ||
      !profilePictureOwner(key) ||
      (context !== null && context !== profileStorage)
    )
      throw new StorageAccessError()
    return key
  } catch {
    throw new APIError('FORBIDDEN', { message: 'Invalid profile image' })
  }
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
    profilePictureOwner(key) !== userId ||
    receipt.provider !== getStorageProvider() ||
    receipt.context !== 'profile-pictures' ||
    !Number.isSafeInteger(receipt.size) ||
    receipt.size <= 0 ||
    receipt.size > MAX_PROFILE_PICTURE_SIZE ||
    key !== receipt.pathname
  ) {
    throw new APIError('FORBIDDEN', { message: 'Upload this image before using it in a profile' })
  }
  await lockImage(tx, key)
  // Cleanup can win the lock before a valid receipt is submitted.
  const size = await getProfileImageSize(key).catch(() => undefined)
  if (size !== receipt.size)
    throw new APIError('CONFLICT', { message: 'Upload the profile image again' })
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

export async function removeUnusedProfileImage(image: string | null | undefined, ownerId?: string) {
  try {
    const key = profileKey(image)
    if (!key || (ownerId && profilePictureOwner(key) !== ownerId)) return
    await db.transaction(async (tx) => {
      await lockImage(tx, key)
      for (const column of [user.image, organization.logo]) {
        // URL parsing treats backslashes as slashes and strips tabs and line breaks.
        const path = sql`translate(${column}, ${'\\\t\n\r'}, '/')`
        const rows = await tx
          .select({ image: column })
          .from(column.table)
          .where(
            sql`strpos(${path}, 'serve/') > 0 and (strpos(${path}, ${key}) > 0 or strpos(${column}, '%') > 0)`
          )
        if (rows.some(({ image }) => profileKey(image) === key)) return
      }
      await deleteFile({ key, context: profileStorage })
    })
  } catch (error) {
    logger.warn('Unable to clean up an unused profile image', { image, error })
  }
}
