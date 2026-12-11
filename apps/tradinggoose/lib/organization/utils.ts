import type { Organization } from '@/lib/organization/types'

export function getUserRole(organization: Organization | null | undefined, userEmail?: string) {
  if (!userEmail) return 'member'
  return organization?.members?.find((member) => member.user?.email === userEmail)?.role ?? 'member'
}

export function calculateSeatUsage(org?: Organization | null) {
  const members = org?.members?.length ?? 0
  const pending = org?.invitations?.filter((inv) => inv.status === 'pending').length ?? 0
  return { used: members + pending, members, pending }
}

/**
 * Validate organization slug format
 */
export function validateSlug(slug: string): boolean {
  const slugRegex = /^[a-z0-9-_]+$/
  return slugRegex.test(slug)
}
