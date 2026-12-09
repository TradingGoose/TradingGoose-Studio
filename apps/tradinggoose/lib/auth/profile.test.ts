import { user } from '@tradinggoose/db/schema'
import { expect, expectTypeOf, it } from 'vitest'
import { defaultProfile, profileSchema, type UserProfile } from './profile'

it('uses the same non-null JSON shape and default in Better Auth and Drizzle', () => {
  expectTypeOf<typeof user.$inferSelect.profile>().toEqualTypeOf<UserProfile>()
  expect(user.profile.getSQLType()).toBe('json')
  expect(user.profile.notNull).toBe(true)
  expect(user.profile.default).toEqual(defaultProfile)
  expect(profileSchema.parse(defaultProfile)).toEqual({ about: null, profileLinks: [] })
})
