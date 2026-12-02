import { db } from '@tradinggoose/db'
import { user } from '@tradinggoose/db/schema'
import { eq } from 'drizzle-orm'
import type { NextRequest } from 'next/server'
import { createLogger } from '@/lib/logs/console/logger'
import { getOwnedProfilePictureKey } from '@/lib/uploads/contexts/profile-pictures'
import { downloadFile } from '@/lib/uploads/core/storage-service'
import { MAX_PROFILE_PICTURE_SIZE } from '@/lib/uploads/utils/validation'
import { createFileResponse, getContentType } from '@/app/api/files/utils'

const logger = createLogger('PublicAvatar')

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ username: string }> }
) {
  const { username } = await params
  const [owner] = await db
    .select({ id: user.id, image: user.image })
    .from(user)
    .where(eq(user.username, username.toLowerCase()))
    .limit(1)

  try {
    const key = owner && getOwnedProfilePictureKey(owner.id, owner.image)
    if (key) {
      const filename = key.split('/').pop()!
      const contentType = getContentType(filename)
      if (contentType.startsWith('image/')) {
        const buffer = await downloadFile({
          key,
          context: 'general',
          maxBytes: MAX_PROFILE_PICTURE_SIZE,
        })
        const response = createFileResponse({ buffer, filename, contentType })
        response.headers.set('Cache-Control', 'no-store')
        return response
      }
    }
  } catch (error) {
    logger.warn('Unable to serve profile picture', error)
  }
  return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } })
}
