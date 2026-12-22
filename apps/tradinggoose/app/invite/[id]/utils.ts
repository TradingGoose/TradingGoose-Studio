import type { Messages } from 'next-intl'

export type InviteErrorCode = keyof Messages['invite']['errors']

export async function getInviteErrorCode(response: Response): Promise<InviteErrorCode> {
  if (response.status === 403) {
    const { code } = await response.json()
    return code === 'ORGANIZATION_MEMBERSHIP_LIMIT_REACHED' ? 'member-limit' : 'email-mismatch'
  }
  if (response.status === 404) return 'invalid-invitation'
  if (response.status !== 400) return 'server-error'

  const { error } = await response.json()
  switch (error) {
    case 'expired':
      return 'expired'
    case 'Invitation already processed':
      return 'already-processed'
    case 'You are already a member of this organization':
      return 'already-member'
    default:
      return 'invalid-invitation'
  }
}
