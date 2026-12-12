import { tryGetCurrentAuthEndpointContext } from '@better-auth/core/context'
import { db } from '@tradinggoose/db'
import { organization, user } from '@tradinggoose/db/schema'
import { APIError } from 'better-auth/api'
import type { OrganizationOptions } from 'better-auth/plugins/organization'
import { inArray } from 'drizzle-orm'
import { createLogger } from '@/lib/logs/console/logger'
import { getStorageProvider } from '@/lib/uploads/core/setup'
import { getServePathPrefix } from '@/lib/uploads/core/storage-client'
import { deleteFile } from '@/lib/uploads/core/storage-service'
import { verifyUploadToken } from '@/lib/uploads/core/upload-token'
import { assertStorageReferenceAccess, extractStorageKey } from '@/lib/uploads/utils/file-utils'

const logger = createLogger('ProfileImages')

export function profileImagePath(key: string) {
  return `${getServePathPrefix()}${encodeURIComponent(key)}?context=profile-pictures`
}

export async function assertProfileImageUpload(
  image: string | null | undefined,
  previous: string | null | undefined,
  userId: string | undefined,
  headers: Headers | undefined
) {
  if (!image?.startsWith('/api/files/serve/') || image === previous) return
  const receipt = await verifyUploadToken(headers?.get('x-profile-upload') ?? '', {
    allowExpired: true,
  })
  if (
    !receipt ||
    receipt.userId !== userId ||
    receipt.provider !== getStorageProvider() ||
    receipt.context !== 'profile-pictures' ||
    image !== profileImagePath(receipt.pathname)
  ) {
    throw new APIError('FORBIDDEN', { message: 'Upload this image before using it in a profile' })
  }
}

export async function validateNativeProfileImage({ image }: { image?: string | null }) {
  const ctx = tryGetCurrentAuthEndpointContext()
  await assertProfileImageUpload(
    image,
    ctx?.context.session?.user.image,
    ctx?.context.session?.user.id,
    ctx?.headers
  )
}

export function organizationProfileImageHooks(): NonNullable<
  OrganizationOptions['organizationHooks']
> {
  return {
    beforeCreateOrganization: async ({ organization, user }) => {
      await assertProfileImageUpload(
        organization.logo,
        null,
        user.id,
        tryGetCurrentAuthEndpointContext()?.headers
      )
    },
    beforeUpdateOrganization: async ({ organization, user, member }) => {
      if (organization.logo === undefined) return
      const ctx = tryGetCurrentAuthEndpointContext()!
      const previous = await ctx.context.adapter.findOne<{ logo: string | null }>({
        model: 'organization',
        where: [{ field: 'id', value: member.organizationId }],
      })
      await assertProfileImageUpload(organization.logo, previous?.logo, user.id, ctx.headers)
    },
  }
}

// Called after persistence, or with an authenticated upload receipt for an unused draft.
export async function removeUnusedProfileImage(image: string | null | undefined) {
  if (!image?.startsWith(getServePathPrefix())) return
  try {
    assertStorageReferenceAccess(image, 'profile-pictures')
    const key = extractStorageKey(image)
    if (!key || key.includes('/')) return
    const paths = [`${getServePathPrefix()}${encodeURIComponent(key)}`, profileImagePath(key)]
    if (!paths.includes(image)) return
    if (
      (await db.select({ id: user.id }).from(user).where(inArray(user.image, paths)).limit(1))
        .length
    )
      return
    if (
      (
        await db
          .select({ id: organization.id })
          .from(organization)
          .where(inArray(organization.logo, paths))
          .limit(1)
      ).length
    )
      return
    await deleteFile({ key, context: 'profile-pictures' })
  } catch (error) {
    logger.warn('Unable to clean up an unused profile image', { image, error })
  }
}
