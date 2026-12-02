import { db } from '@tradinggoose/db'
import { user } from '@tradinggoose/db/schema'
import { eq } from 'drizzle-orm'
import { type NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { getSession } from '@/lib/auth'
import { createLogger } from '@/lib/logs/console/logger'
import { getOwnedProfilePictureKey } from '@/lib/uploads/contexts/profile-pictures'
import { deleteFile } from '@/lib/uploads/core/storage-service'
import { generateRequestId } from '@/lib/utils'

const logger = createLogger('UpdateUserProfileAPI')

const imageSchema = z
  .string()
  .refine(
    (val) => val.startsWith('http://') || val.startsWith('https://') || val.startsWith('/api/'),
    { message: 'Invalid image URL' }
  )

const UpdateProfileSchema = z
  .strictObject({
    name: z.string().min(1, 'Display name is required').optional(),
    image: imageSchema.nullable().optional(),
  })
  .refine((data) => Object.keys(data).length > 0, { message: 'Provide a profile field' })

const profileFields = {
  id: user.id,
  name: user.name,
  email: user.email,
  image: user.image,
  profile: user.profile,
  updatedAt: user.updatedAt,
}

export const dynamic = 'force-dynamic'

export async function PATCH(request: NextRequest) {
  const requestId = generateRequestId()

  try {
    const session = await getSession()

    if (!session?.user?.id) {
      logger.warn(`[${requestId}] Unauthorized profile update attempt`)
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const userId = session.user.id
    const body = await request.json()

    const validatedData = UpdateProfileSchema.parse(body)

    const owner = eq(user.id, userId)
    let previousImage: string | null = null
    const [updatedUser] = await db.transaction(async (tx) => {
      if (validatedData.image !== undefined) {
        const [previous] = await tx
          .select({ image: user.image })
          .from(user)
          .where(owner)
          .for('update')
        previousImage = previous?.image ?? null
      }
      return tx
        .update(user)
        .set({ ...validatedData, updatedAt: new Date() })
        .where(owner)
        .returning(profileFields)
    })

    if (!updatedUser) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 })
    }

    if (previousImage && previousImage !== updatedUser.image) {
      try {
        const key = getOwnedProfilePictureKey(userId, previousImage)
        if (key && key !== getOwnedProfilePictureKey(userId, updatedUser.image)) {
          await deleteFile({ key, context: 'general' })
        }
      } catch (error) {
        logger.warn('Could not remove the previous profile picture', error)
      }
    }

    logger.info(`[${requestId}] User profile updated`, {
      userId,
      updatedFields: Object.keys(validatedData),
    })

    return NextResponse.json({
      success: true,
      user: updatedUser,
    })
  } catch (error: any) {
    if (error instanceof z.ZodError) {
      logger.warn(`[${requestId}] Invalid profile data`, {
        errors: error.issues,
      })
      return NextResponse.json(
        { error: 'Invalid profile data', details: error.issues },
        { status: 400 }
      )
    }

    logger.error(`[${requestId}] Profile update error`, error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

// GET endpoint to fetch current user profile
export async function GET() {
  const requestId = generateRequestId()

  try {
    const session = await getSession()

    if (!session?.user?.id) {
      logger.warn(`[${requestId}] Unauthorized profile fetch attempt`)
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const userId = session.user.id

    const [userRecord] = await db
      .select({ ...profileFields, emailVerified: user.emailVerified })
      .from(user)
      .where(eq(user.id, userId))
      .limit(1)

    if (!userRecord) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 })
    }

    return NextResponse.json({
      user: userRecord,
    })
  } catch (error: any) {
    logger.error(`[${requestId}] Profile fetch error`, error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
