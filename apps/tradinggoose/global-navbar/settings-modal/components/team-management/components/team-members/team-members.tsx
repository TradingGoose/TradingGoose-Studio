import { useEffect, useState } from 'react'
import { LogOut, UserX, X } from 'lucide-react'
import { useLocale, useTranslations } from 'next-intl'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { createLogger } from '@/lib/logs/console/logger'
import type { Invitation, Member, Organization } from '@/lib/organization/types'
import { formatUsd } from '@/i18n/formatters'

const logger = createLogger('TeamMembers')
const DEFAULT_AVATAR_SRC = '/profile/avatar.png'

interface TeamMembersProps {
  organization: Organization
  currentUserEmail: string
  isAdminOrOwner: boolean
  actionsDisabled: boolean
  pendingInvitationId?: string | null
  error?: string | null
  onRemoveMember: (member: Member) => void
  onCancelInvitation: (invitationId: string) => Promise<void>
}

interface BaseItem {
  id: string
  name: string
  email: string
  avatarInitial: string
  avatarUrl?: string | null
  usage: string
}

interface MemberItem extends BaseItem {
  type: 'member'
  role: string
  member: Member
}

interface InvitationItem extends BaseItem {
  type: 'invitation'
  invitation: Invitation
}

type TeamMemberItem = MemberItem | InvitationItem
type MemberUsage = { teamId: string; costs: Map<string, number>; shared?: number }

export function TeamMembers({
  organization,
  currentUserEmail,
  isAdminOrOwner,
  actionsDisabled,
  pendingInvitationId,
  error,
  onRemoveMember,
  onCancelInvitation,
}: TeamMembersProps) {
  const copy = useTranslations('workspace.settingsModal.team.members')
  const roles = useTranslations('workspace.switcher.roles')
  const locale = useLocale()
  const teamId = isAdminOrOwner ? organization.id : undefined
  const [usage, setUsage] = useState<MemberUsage>()
  const current = usage?.teamId === teamId ? usage : undefined
  const sharedUsageTotal = current?.shared

  useEffect(() => {
    setUsage(undefined)
    if (!teamId) return

    let ignore = false
    const fetchMemberUsage = async () => {
      const next: MemberUsage = { teamId, costs: new Map() }
      try {
        const response = await fetch(`/api/organizations/${teamId}/members?include=usage`)
        if (response.ok) {
          const result = await response.json()
          if (
            result.usageScope === 'pooled' &&
            typeof result.sharedCurrentPeriodCost === 'number'
          ) {
            next.shared = result.sharedCurrentPeriodCost
          } else if (result.usageScope === 'individual') {
            for (const { userId, currentPeriodCost } of result.data) {
              if (typeof currentPeriodCost === 'number') next.costs.set(userId, currentPeriodCost)
            }
          }
        }
      } catch (error) {
        if (!ignore) logger.error('Failed to fetch member usage data', { error })
      }
      if (!ignore) setUsage(next)
    }

    void fetchMemberUsage()
    return () => {
      ignore = true
    }
  }, [teamId])

  // Combine members and pending invitations into a single list
  const teamItems: TeamMemberItem[] = []

  // Add existing members
  if (organization.members) {
    organization.members.forEach((member: Member) => {
      const userId = member.user?.id
      const usageAmount = userId ? current?.costs.get(userId) : undefined
      const name = member.user?.name || copy('unknown')
      const usage =
        sharedUsageTotal !== undefined
          ? copy('sharedPool')
          : usageAmount === undefined
            ? '-'
            : formatUsd(locale, usageAmount)

      const memberItem: MemberItem = {
        type: 'member',
        id: member.id,
        name,
        email: member.user?.email || '',
        avatarInitial: name.charAt(0).toUpperCase(),
        avatarUrl: member.user?.image ?? null,
        usage,
        role: member.role,
        member,
      }

      teamItems.push(memberItem)
    })
  }

  // Add pending invitations
  const pendingInvitations = organization.invitations?.filter(
    (invitation) => invitation.status === 'pending'
  )
  if (pendingInvitations) {
    pendingInvitations.forEach((invitation: Invitation) => {
      const emailPrefix = invitation.email.split('@')[0]

      const invitationItem: InvitationItem = {
        type: 'invitation',
        id: invitation.id,
        name: emailPrefix,
        email: invitation.email,
        avatarInitial: emailPrefix.charAt(0).toUpperCase(),
        avatarUrl: null,
        usage: '-',
        invitation,
      }

      teamItems.push(invitationItem)
    })
  }

  if (teamItems.length === 0) {
    return <div className='text-center text-muted-foreground text-sm'>{copy('empty')}</div>
  }

  // Check if current user can leave (is a member but not owner)
  const currentUserMember = organization.members?.find((m) => m.user?.email === currentUserEmail)
  const canLeaveOrganization =
    currentUserMember && currentUserMember.role !== 'owner' && currentUserMember.user?.id

  return (
    <div className='flex flex-col gap-4'>
      {/* Header - simple like account page */}
      <div>
        <h4 className='font-medium text-sm'>{copy('title')}</h4>
        {sharedUsageTotal !== undefined && (
          <p className='mt-1 text-muted-foreground text-xs'>
            {copy('sharedUsage', { amount: formatUsd(locale, sharedUsageTotal) })}
          </p>
        )}
      </div>

      {error ? (
        <Alert role='alert' variant='destructive'>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      {/* Members list - clean like account page */}
      <div className='space-y-4'>
        {teamItems.map((item) => (
          <div key={item.id} className='flex items-center justify-between'>
            {/* Member info */}
            <div className='flex flex-1 items-center gap-3'>
              {/* Avatar */}
              <Avatar className='h-8 w-8'>
                {item.type === 'member' && (
                  <AvatarImage
                    key={item.avatarUrl ?? DEFAULT_AVATAR_SRC}
                    src={item.avatarUrl ?? DEFAULT_AVATAR_SRC}
                    alt={item.name}
                  />
                )}
                <AvatarFallback
                  className={`border-0 font-medium text-sm ${
                    item.type === 'member'
                      ? 'bg-[var(--primary)]/10 text-muted-foreground'
                      : 'bg-muted text-muted-foreground'
                  }`}
                >
                  {item.avatarInitial}
                </AvatarFallback>
              </Avatar>

              {/* Name and email */}
              <div className='min-w-0 flex-1'>
                <div className='flex items-center gap-2'>
                  <span className='truncate font-medium text-sm'>{item.name}</span>
                  {item.type === 'member' && (
                    <span
                      className={`inline-flex h-[1.125rem] items-center rounded-md px-2 py-0 font-medium text-xs ${
                        item.role === 'owner'
                          ? 'gradient-text border-gradient-primary/20 bg-gradient-to-b from-gradient-primary via-gradient-secondary to-gradient-primary'
                          : 'bg-[var(--primary)]/10 text-muted-foreground'
                      } `}
                    >
                      {roles(item.role === 'owner' || item.role === 'admin' ? item.role : 'member')}
                    </span>
                  )}
                  {item.type === 'invitation' && (
                    <span className='inline-flex h-[1.125rem] items-center rounded-md bg-muted px-2 py-0 font-medium text-muted-foreground text-xs'>
                      {copy('pending')}
                    </span>
                  )}
                </div>
                <div className='truncate text-muted-foreground text-xs'>{item.email}</div>
              </div>

              {/* Usage stats - matching subscription layout */}
              {isAdminOrOwner && (
                <div className='hidden items-center text-xs tabular-nums sm:flex'>
                  <div className='text-center'>
                    <div className='text-muted-foreground'>
                      {sharedUsageTotal !== undefined ? copy('billing') : copy('usage')}
                    </div>
                    <div className='font-medium'>
                      {!current && item.type === 'member' ? (
                        <span className='inline-block h-3 w-12 animate-pulse rounded bg-muted' />
                      ) : (
                        item.usage
                      )}
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Actions */}
            <div className='ml-4 flex gap-1'>
              {/* Admin/Owner can remove other members */}
              {isAdminOrOwner &&
                item.type === 'member' &&
                item.role !== 'owner' &&
                item.email !== currentUserEmail && (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          variant='outline'
                          size='sm'
                          onClick={() => onRemoveMember(item.member)}
                          disabled={actionsDisabled}
                          className='h-8 w-8 rounded-sm p-0'
                        >
                          <UserX className='h-4 w-4' />
                        </Button>
                      }
                    />
                    <TooltipContent side='left'>{copy('removeMemberTooltip')}</TooltipContent>
                  </Tooltip>
                )}

              {/* Admin can cancel invitations */}
              {isAdminOrOwner && item.type === 'invitation' && (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        variant='outline'
                        size='sm'
                        onClick={() => void onCancelInvitation(item.invitation.id)}
                        disabled={actionsDisabled}
                        focusableWhenDisabled={pendingInvitationId === item.invitation.id}
                        aria-busy={pendingInvitationId === item.invitation.id ? true : undefined}
                        className='h-8 w-8 rounded-sm p-0'
                      >
                        {pendingInvitationId === item.invitation.id ? (
                          <span className='h-4 w-4 animate-spin rounded-full border-2 border-current border-r-transparent' />
                        ) : (
                          <X className='h-4 w-4' />
                        )}
                      </Button>
                    }
                  />
                  <TooltipContent side='left'>
                    {pendingInvitationId === item.invitation.id
                      ? copy('cancelling')
                      : copy('cancelInvitationTooltip')}
                  </TooltipContent>
                </Tooltip>
              )}
            </div>
          </div>
        ))}
      </div>

      {/* Leave Organization button */}
      {canLeaveOrganization && (
        <div className='border-t pt-4'>
          <Button
            variant='outline'
            size='default'
            disabled={actionsDisabled}
            onClick={() => {
              if (!currentUserMember?.user?.id) {
                logger.error('Cannot leave organization: missing user ID', { currentUserMember })
                return
              }
              onRemoveMember(currentUserMember)
            }}
            className='w-full hover:bg-card'
          >
            <LogOut className='mr-2 h-4 w-4' />
            {copy('leaveOrganization')}
          </Button>
        </div>
      )}
    </div>
  )
}
