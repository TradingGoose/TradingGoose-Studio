import { db } from '@tradinggoose/db'
import { user } from '@tradinggoose/db/schema'
import { APIError } from 'better-auth/api'
import { eq } from 'drizzle-orm'
import { type NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { getSession } from '@/lib/auth'
import { createLogger } from '@/lib/logs/console/logger'
import {
  assertProfileImageUpload,
  removeUnusedProfileImage,
} from '@/lib/uploads/contexts/profile-images'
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
    image: z.union([imageSchema, z.literal(null)]).optional(),
  })
  .refine((data) => data.name !== undefined || data.image !== undefined, {
    message: 'At least one field (name or image) must be provided',
  })

interface UpdateData {
  updatedAt: Date
  name?: string
  image?: string | null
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

    const updateData: UpdateData = { updatedAt: new Date() }
    if (validatedData.name !== undefined) updateData.name = validatedData.name
    if (validatedData.image !== undefined) updateData.image = validatedData.image

    const { updatedUser, previousImage } = await db.transaction(async (tx) => {
      const [previous] = await tx
        .select({ image: user.image })
        .from(user)
        .where(eq(user.id, userId))
        .limit(1)
        .for('update')
      await assertProfileImageUpload(validatedData.image, previous?.image, userId, request.headers)
      const [updatedUser] = await tx
        .update(user)
        .set(updateData)
        .where(eq(user.id, userId))
        .returning()
      return { updatedUser, previousImage: previous?.image }
    })

    if (!updatedUser) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 })
    }
    if (validatedData.image !== undefined && previousImage !== updatedUser.image)
      await removeUnusedProfileImage(previousImage)

    logger.info(`[${requestId}] User profile updated`, {
      userId,
      updatedFields: Object.keys(validatedData),
    })

    return NextResponse.json({
      success: true,
      user: {
        id: updatedUser.id,
        name: updatedUser.name,
        email: updatedUser.email,
        image: updatedUser.image,
      },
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
      .select({
        id: user.id,
        name: user.name,
        email: user.email,
        image: user.image,
        emailVerified: user.emailVerified,
      })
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
