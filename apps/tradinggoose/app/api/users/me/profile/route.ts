import { db } from '@tradinggoose/db'
import { user } from '@tradinggoose/db/schema'
import { APIError } from 'better-auth/api'
import { eq } from 'drizzle-orm'
import { type NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { getSession } from '@/lib/auth'
import { createLogger } from '@/lib/logs/console/logger'
import { prepareUserImage, removeUnusedProfileImage } from '@/lib/uploads/contexts/profile-images'
import { profileLinkSchema } from '@/lib/urls/profile-link'
import { generateRequestId } from '@/lib/utils'

const logger = createLogger('UpdateUserProfileAPI')

const imageSchema = z
  .string()
  .refine(
    (val) => val.startsWith('http://') || val.startsWith('https://') || val.startsWith('/api/'),
    { message: 'Invalid image URL' }
  )

const UpdateProfileSchema = z
  .object({
    name: z.string().min(1, 'Display name is required').optional(),
    image: imageSchema.nullable().optional(),
    about: z
      .string()
      .trim()
      .nullable()
      .transform((value) => value || null)
      .optional(),
    profileLinks: z
      .array(
        z
          .string()
          .trim()
          .pipe(z.union([z.literal(''), profileLinkSchema]))
      )
      .transform((links) => links.filter(Boolean))
      .optional(),
  })
  .refine((data) => Object.keys(data).length > 0, { message: 'Provide a profile field' })

const profileFields = {
  id: user.id,
  name: user.name,
  email: user.email,
  image: user.image,
  about: user.about,
  profileLinks: user.profileLinks,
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
    const validatedData = UpdateProfileSchema.parse(await request.json())
    const { updatedUser, previousImage } = await db.transaction(async (tx) => {
      const previousImage = await prepareUserImage(tx, userId, validatedData.image, request.headers)
      const [updatedUser] = await tx
        .update(user)
        .set({ ...validatedData, updatedAt: new Date() })
        .where(eq(user.id, userId))
        .returning(profileFields)
      return { updatedUser, previousImage }
    })

    if (!updatedUser) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 })
    }
    if (validatedData.image !== undefined && previousImage !== updatedUser.image)
      await removeUnusedProfileImage(previousImage, userId)

    logger.info(`[${requestId}] User profile updated`, {
      userId,
      updatedFields: Object.keys(validatedData),
    })

    return NextResponse.json({
      success: true,
      user: updatedUser,
    })
  } catch (error: any) {
    if (error instanceof APIError)
      return NextResponse.json({ error: error.message }, { status: error.statusCode })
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
