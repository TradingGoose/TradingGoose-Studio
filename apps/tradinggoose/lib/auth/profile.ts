import { z } from 'zod'
import { profileLinkSchema } from '@/lib/urls/profile-link'

export const profileSchema = z.strictObject({
  about: z
    .string()
    .trim()
    .nullable()
    .transform((value) => value || null),
  profileLinks: z
    .array(
      z
        .string()
        .trim()
        .pipe(z.union([z.literal(''), profileLinkSchema]))
    )
    .transform((links) => links.filter(Boolean)),
})

export type UserProfile = z.infer<typeof profileSchema>
export const defaultProfile: UserProfile = { about: null, profileLinks: [] }

export const profileField = {
  type: 'json',
  required: false,
  defaultValue: defaultProfile,
  validator: { input: profileSchema },
} as const
