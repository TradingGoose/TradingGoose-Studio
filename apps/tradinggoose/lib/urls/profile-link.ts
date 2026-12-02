import { z } from 'zod'

export const profileLinkSchema = z
  .string()
  .regex(/^https?:\/\//i)
  .pipe(z.url({ protocol: /^https?$/ }))
