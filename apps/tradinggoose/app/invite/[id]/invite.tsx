'use client'

import { useEffect, useState } from 'react'
import { useParams, useSearchParams } from 'next/navigation'
import { useMessages } from 'next-intl'
import { client, useSession } from '@/lib/auth-client'
import { createLogger } from '@/lib/logs/console/logger'
import { getInviteErrorCode, type InviteErrorCode } from '@/app/invite/[id]/utils'
import { InviteLayout, InviteStatusCard } from '@/app/invite/components'
import { getQueryClient } from '@/app/query-provider'
import { refreshMemberships } from '@/hooks/queries/organization'
import { useRouter } from '@/i18n/navigation'
import { formatTemplate } from '@/i18n/utils'

const logger = createLogger('InviteById')

export default function Invite() {
  const router = useRouter()
  const params = useParams()
  const inviteId = params.id as string
  const searchParams = useSearchParams()
  const { data: session, isPending } = useSession()
  const copy = useMessages()
  const inviteCopy = copy.invite
  const [invitation, setInvitation] = useState<{ name: string; organizationId?: string }>()
  const [isLoading, setIsLoading] = useState(true)
  const [error, setError] = useState<InviteErrorCode | null>(null)
  const [isAccepting, setIsAccepting] = useState(false)
  const [accepted, setAccepted] = useState(false)
  const [isNewUser, setIsNewUser] = useState(false)
  const [token, setToken] = useState<string | null>(null)

  useEffect(() => {
    const errorReason = searchParams.get('error')

    if (errorReason) {
      setError(
        Object.hasOwn(inviteCopy.errors, errorReason) ? (errorReason as InviteErrorCode) : 'unknown'
      )
      setIsLoading(false)
      return
    }

    const isNew = searchParams.get('new') === 'true'
    setIsNewUser(isNew)

    const tokenFromQuery = searchParams.get('token')
    const effectiveToken = tokenFromQuery || inviteId

    if (effectiveToken) {
      setToken(effectiveToken)
      sessionStorage.setItem('inviteToken', effectiveToken)
    }
  }, [searchParams, inviteId, inviteCopy.errors])

  useEffect(() => {
    if (!session?.user || !token) return

    async function fetchInvitationDetails() {
      setIsLoading(true)
      try {
        const workspaceInviteResponse = await fetch(`/api/workspaces/invitations/${inviteId}`, {
          method: 'GET',
        })

        if (workspaceInviteResponse.ok) {
          const data = await workspaceInviteResponse.json()
          setInvitation({ name: data.workspaceName || inviteCopy.defaultWorkspaceName })
          return
        }

        const { data, error } = await client.organization.getInvitation({ query: { id: inviteId } })
        if (!data) {
          setError(
            error?.code === 'YOU_ARE_NOT_THE_RECIPIENT_OF_THE_INVITATION'
              ? 'email-mismatch'
              : 'invalid-invitation'
          )
          return
        }
        if (!data.organizationId) {
          setError('missing-invitation-id')
          return
        }
        setInvitation({
          name: data.organizationName || inviteCopy.defaultOrganizationName,
          organizationId: data.organizationId,
        })
      } catch (err) {
        logger.error('Error fetching invitation:', err)
        setError('server-error')
      } finally {
        setIsLoading(false)
      }
    }

    fetchInvitationDetails()
  }, [session?.user, inviteId, token, inviteCopy])

  const handleAcceptInvitation = async () => {
    if (!session?.user || !invitation) return

    setIsAccepting(true)
    const { organizationId } = invitation
    if (!organizationId) {
      const acceptParams = new URLSearchParams({
        token: token || '',
      })

      window.location.assign(
        `/api/workspaces/invitations/${encodeURIComponent(inviteId)}?${acceptParams.toString()}`
      )
      return
    }

    try {
      const response = await fetch(`/api/organizations/${organizationId}/invitations/${inviteId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ status: 'accepted' }),
      })
      if (!response.ok) {
        setError(await getInviteErrorCode(response))
        return
      }

      await refreshMemberships(getQueryClient())
      await client.organization.setActive({ organizationId })
      setAccepted(true)
      setTimeout(() => router.push('/workspace'), 2000)
    } catch (err) {
      logger.error('Error accepting invitation:', err)
      setError('server-error')
    } finally {
      setIsAccepting(false)
    }
  }

  const getCallbackUrl = () => {
    return `/invite/${inviteId}${token && token !== inviteId ? `?token=${token}` : ''}`
  }

  if (!session?.user && !isPending) {
    const callbackUrl = encodeURIComponent(getCallbackUrl())

    return (
      <InviteLayout>
        <InviteStatusCard
          type='login'
          title={inviteCopy.login.title}
          description={
            isNewUser
              ? inviteCopy.login.newUserDescription
              : inviteCopy.login.existingUserDescription
          }
          icon='userPlus'
          actions={[
            ...(isNewUser
              ? [
                  {
                    label: inviteCopy.login.createAccount,
                    onClick: () =>
                      router.push(`/signup?callbackUrl=${callbackUrl}&invite_flow=true`),
                  },
                  {
                    label: inviteCopy.login.iAlreadyHaveAccount,
                    onClick: () =>
                      router.push(`/login?callbackUrl=${callbackUrl}&invite_flow=true`),
                    variant: 'outline' as const,
                  },
                ]
              : [
                  {
                    label: inviteCopy.login.signIn,
                    onClick: () =>
                      router.push(`/login?callbackUrl=${callbackUrl}&invite_flow=true`),
                  },
                  {
                    label: inviteCopy.login.createAccount,
                    onClick: () =>
                      router.push(`/signup?callbackUrl=${callbackUrl}&invite_flow=true&new=true`),
                    variant: 'outline' as const,
                  },
                ]),
            {
              label: copy.auth.common.returnHome,
              onClick: () => router.push('/'),
            },
          ]}
        />
      </InviteLayout>
    )
  }

  if (isLoading || isPending) {
    return (
      <InviteLayout>
        <InviteStatusCard
          type='loading'
          title={inviteCopy.loadingTitle}
          description={inviteCopy.loadingDescription}
        />
      </InviteLayout>
    )
  }

  if (error || !invitation) {
    return (
      <InviteLayout>
        <InviteStatusCard
          type='error'
          title={inviteCopy.error.title}
          description={inviteCopy.errors[error ?? 'invalid-invitation']}
          icon='error'
          isExpiredError={error === 'expired'}
          actions={[
            {
              label: copy.auth.common.returnHome,
              onClick: () => router.push('/'),
              variant: 'default' as const,
            },
          ]}
        />
      </InviteLayout>
    )
  }

  if (accepted) {
    return (
      <InviteLayout>
        <InviteStatusCard
          type='success'
          title={inviteCopy.success.title}
          description={formatTemplate(inviteCopy.success.description, { name: invitation.name })}
          icon='success'
          actions={[
            {
              label: copy.auth.common.returnHome,
              onClick: () => router.push('/'),
            },
          ]}
        />
      </InviteLayout>
    )
  }

  return (
    <InviteLayout>
      <InviteStatusCard
        type='invitation'
        title={
          invitation.organizationId
            ? inviteCopy.invitation.organizationTitle
            : inviteCopy.invitation.workspaceTitle
        }
        description={formatTemplate(inviteCopy.invitation.description, {
          name: invitation.name,
        })}
        icon={invitation.organizationId ? 'users' : 'mail'}
        actions={[
          {
            label: inviteCopy.invitation.accept,
            onClick: handleAcceptInvitation,
            disabled: isAccepting,
            loading: isAccepting,
          },
          {
            label: copy.auth.common.returnHome,
            onClick: () => router.push('/'),
            variant: 'ghost',
          },
        ]}
      />
    </InviteLayout>
  )
}
