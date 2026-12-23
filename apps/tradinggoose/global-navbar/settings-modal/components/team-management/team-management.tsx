import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { isSafeUrlScheme } from '@better-auth/core/utils/url'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useLocale, useTranslations } from 'next-intl'
import { Button, Skeleton } from '@/components/ui'
import { client, useSession } from '@/lib/auth-client'
import { EMPTY_BILLING_TIER_SUMMARY } from '@/lib/billing/tier-summary'
import type { BillingTierSummary } from '@/lib/billing/types'
import { createLogger } from '@/lib/logs/console/logger'
import { getUserRole, type Member, type Organization, validateSlug } from '@/lib/organization'
import { getOrganizationAccessState } from '@/lib/organization/access'
import { useSubscriptionUpgrade } from '@/lib/subscription/upgrade'
import {
  organizationMutationOptions,
  useAvailableOrganizationBillingWorkspaces,
  useOrganizationBilling,
  useOrganizationBillingWorkspaces,
  useOrganizations,
} from '@/hooks/queries/organization'
import { usePrivateTierAccessForm } from '@/hooks/queries/private-tier-access'
import { usePublicBillingCatalog } from '@/hooks/queries/public-billing-catalog'
import { useAdminWorkspaces } from '@/hooks/queries/workspace'
import type { LocaleCode } from '@/i18n/utils'
import { BillingPlans } from '../subscription/subscription'
import {
  getSubscriptionSurfaceState,
  mergeAccessibleBillingTiers,
} from '../subscription/subscription-permissions'
import {
  MemberInvitationCard,
  NoOrganizationView,
  RemoveMemberDialog,
  TeamMembers,
  TeamUsage,
  WorkspaceBilling,
} from './components'

const logger = createLogger('TeamManagement')

function useTeamSignal(teamId: string) {
  const signal = useRef<AbortSignal | undefined>(undefined)
  useLayoutEffect(() => {
    if (!teamId) return
    const controller = new AbortController()
    signal.current = controller.signal
    return () => controller.abort()
  }, [teamId])
  return signal
}

export function TeamManagement() {
  const copy = useTranslations('workspace.settingsModal.team')
  const list = useOrganizations()
  const organization = list.data?.activeOrganization
  const purchaseSignal = useTeamSignal(organization?.id ?? '')
  if (list.isLoading) return <Skeleton className='mx-6 my-4 h-20' />
  if (!list.isSuccess)
    return (
      <p role='alert' className='px-6 py-4 text-destructive'>
        {copy('errors.loadFailed')}
      </p>
    )
  const billingEnabled = list.data.billingData.data.billingEnabled === true
  if (!organization) return <CreateTeam billingEnabled={billingEnabled} />
  return (
    <ActiveTeam
      key={organization.id}
      organization={organization}
      billingEnabled={billingEnabled}
      purchaseSignal={purchaseSignal}
    />
  )
}

function CreateTeam({ billingEnabled }: { billingEnabled: boolean }) {
  const { data: session } = useSession()
  const copy = useTranslations('workspace.settingsModal.team')
  const create = useMutation(organizationMutationOptions.createOrganization(useQueryClient()))
  const [name, setName] = useState(() =>
    session?.user?.name ? copy('defaultTeamName', { name: session.user.name }) : ''
  )
  const [slug, setSlug] = useState('')
  const [error, setError] = useState<string | null>(null)
  const { canCreateOrganization } = getOrganizationAccessState({
    billingEnabled,
    hasOrganization: false,
    isOrganizationAdmin: false,
  })
  return (
    <NoOrganizationView
      canCreateOrganization={canCreateOrganization}
      orgName={name}
      orgSlug={slug}
      onOrgNameChange={(event) => setName(event.target.value)}
      setOrgSlug={setSlug}
      isCreatingOrg={create.isPending}
      error={error}
      onCreateOrganization={async () => {
        if (!name.trim()) return setError(copy('errors.nameRequired'))
        if (!validateSlug(slug.trim())) return setError(copy('errors.invalidSlug'))
        setError(null)
        try {
          await create.mutateAsync({ name: name.trim(), slug: slug.trim() })
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : copy('errors.actionFailed'))
        }
      }}
    />
  )
}

function ActiveTeam({
  organization,
  billingEnabled,
  purchaseSignal,
}: {
  organization: Organization
  billingEnabled: boolean
  purchaseSignal: RefObject<AbortSignal | undefined>
}) {
  const { data: session } = useSession()
  const { handleUpgrade } = useSubscriptionUpgrade()
  const locale = useLocale() as LocaleCode
  const copy = useTranslations('workspace.settingsModal.team')
  const queryClient = useQueryClient()

  const teamId = organization.id
  const roles = useTranslations('workspace.switcher.roles')
  const userRole = getUserRole(organization, session?.user?.email)
  const isOrganizationOwner = userRole === 'owner'
  const adminOrOwner = isOrganizationOwner || userRole === 'admin'
  const viewSignal = useTeamSignal(teamId)

  const billing = useOrganizationBilling(teamId)
  const { data: publicBillingCatalog, isLoading: isLoadingPublicBillingCatalog } =
    usePublicBillingCatalog()
  const access = usePrivateTierAccessForm()

  const inviteMutation = useMutation(organizationMutationOptions.inviteMember(queryClient, locale))
  const removeMemberMutation = useMutation(organizationMutationOptions.removeMember(queryClient))
  const assignWorkspaceToOrganizationMutation = useMutation(
    organizationMutationOptions.assignWorkspace(queryClient)
  )
  const cancelInvitationMutation = useMutation(
    organizationMutationOptions.cancelInvitation(queryClient)
  )
  const releaseWorkspaceFromOrganizationMutation = useMutation(
    organizationMutationOptions.releaseWorkspace(queryClient)
  )
  const { data: adminWorkspaces = [], refetch: refetchAdminWorkspaces } = useAdminWorkspaces(
    session?.user?.id
  )
  const billed = useOrganizationBillingWorkspaces(teamId, adminOrOwner)
  const available = useAvailableOrganizationBillingWorkspaces(teamId, adminOrOwner)

  const [invitedWorkspaceCount, setInvitedWorkspaceCount] = useState<number | null>(null)
  const [inviteEmail, setInviteEmail] = useState('')
  const [showWorkspaceInvite, setShowWorkspaceInvite] = useState(false)
  const [selectedWorkspaces, setSelectedWorkspaces] = useState<
    Array<{ workspaceId: string; permission: string }>
  >([])
  const [removing, setRemoving] = useState<Member>()
  const leaving = removing?.user?.email === session?.user?.email
  const invitationTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(invitationTimer.current), [])
  const [pendingAction, setPendingAction] = useState<string | null>(null)
  const [actionError, setActionError] = useState<{ action: string; message: string } | null>(null)
  const actionLockRef = useRef(false)

  const isPending =
    Boolean(pendingAction) ||
    inviteMutation.isPending ||
    removeMemberMutation.isPending ||
    assignWorkspaceToOrganizationMutation.isPending ||
    cancelInvitationMutation.isPending ||
    releaseWorkspaceFromOrganizationMutation.isPending

  const runAction = useCallback(
    async (action: string, operation: () => Promise<unknown>) => {
      const signal = viewSignal.current
      if (!signal || signal.aborted || actionLockRef.current || isPending) return false
      actionLockRef.current = true
      setPendingAction(action)
      setActionError(null)
      try {
        await operation()
        return !signal.aborted
      } catch (cause) {
        if (signal.aborted) return false
        logger.error('Organization action failed', { action, error: cause })
        setActionError({
          action,
          message:
            cause instanceof Error && (action === 'portal' || action.startsWith('subscribe:'))
              ? cause.message
              : copy('errors.actionFailed'),
        })
        return false
      } finally {
        if (!signal.aborted) {
          actionLockRef.current = false
          setPendingAction(null)
        }
      }
    },
    [isPending, copy, viewSignal]
  )

  const organizationBillingPayload =
    billing.isSuccess && billing.data?.organizationId === teamId ? billing.data : null
  const organizationSubscriptionTier = organizationBillingPayload?.subscriptionTier ?? null
  const availableOrganizationTiers = mergeAccessibleBillingTiers(
    publicBillingCatalog?.publicTiers,
    access.query.data?.privateTiers
  )
  const organizationPlanSurface = getSubscriptionSurfaceState({
    subscription: {
      isFree: false,
      isPaid: Boolean(organizationSubscriptionTier),
      tier:
        organizationSubscriptionTier ??
        ({
          ...EMPTY_BILLING_TIER_SUMMARY,
          ownerType: 'organization',
          usageScope: 'pooled',
        } satisfies BillingTierSummary),
    },
    userRole: { isOrganizationOwner },
    publicTiers: availableOrganizationTiers,
    enterprisePlaceholder: publicBillingCatalog?.enterprisePlaceholder ?? null,
  })
  const canManageBilling =
    billingEnabled &&
    isOrganizationOwner &&
    organizationBillingPayload?.billingEnabled &&
    organizationBillingPayload.userRole === 'owner'
  const canShowOrganizationPlans =
    canManageBilling && !isLoadingPublicBillingCatalog && !access.query.isLoading
  const billingDisabled = !billingEnabled || organizationBillingPayload?.billingEnabled === false

  useEffect(() => {
    if (session?.user?.id && adminOrOwner) {
      void refetchAdminWorkspaces()
    }
  }, [session?.user?.id, adminOrOwner, refetchAdminWorkspaces])

  const handleInviteMember = useCallback(async () => {
    if (!session?.user || !inviteEmail.trim()) return

    const workspaceInvitations =
      selectedWorkspaces.length > 0
        ? selectedWorkspaces.map((w) => ({
            workspaceId: w.workspaceId,
            permission: w.permission as 'admin' | 'write' | 'read',
          }))
        : undefined
    const succeeded = await runAction('invite', () =>
      inviteMutation.mutateAsync({
        email: inviteEmail.trim(),
        orgId: teamId,
        workspaceInvitations,
      })
    )
    if (succeeded) {
      setInvitedWorkspaceCount(workspaceInvitations?.length ?? 0)
      clearTimeout(invitationTimer.current)
      invitationTimer.current = setTimeout(() => setInvitedWorkspaceCount(null), 3000)
      setInviteEmail('')
      setSelectedWorkspaces([])
      setShowWorkspaceInvite(false)
    }
  }, [session?.user?.id, teamId, inviteEmail, selectedWorkspaces, inviteMutation, runAction])

  const handleWorkspaceToggle = useCallback((workspaceId: string, permission: string) => {
    setSelectedWorkspaces((prev) => {
      const exists = prev.find((w) => w.workspaceId === workspaceId)

      if (!permission) {
        return prev.filter((w) => w.workspaceId !== workspaceId)
      }

      if (exists) {
        return prev.map((w) => (w.workspaceId === workspaceId ? { ...w, permission } : w))
      }

      return [...prev, { workspaceId, permission }]
    })
  }, [])

  async function confirmRemoveMember() {
    const memberId = removing?.user?.id
    if (!session?.user || !memberId || (!leaving && !adminOrOwner)) return
    if (
      await runAction('remove', () => removeMemberMutation.mutateAsync({ memberId, orgId: teamId }))
    ) {
      setRemoving(undefined)
    }
  }

  const billedWorkspaces =
    billed.isSuccess && billed.data.organizationId === teamId
      ? billed.data.workspaces.filter(
          ({ billingOwner }) =>
            billingOwner.type === 'organization' && billingOwner.organizationId === teamId
        )
      : []
  const availableWorkspaces =
    available.isSuccess && available.data.organizationId === teamId
      ? available.data.workspaces.filter(
          ({ billingOwner, ownerId }) =>
            billingOwner.type === 'user' && ownerId === session?.user?.id
        )
      : []
  async function changeWorkspaceBilling(action: 'assign' | 'release', workspaceId: string) {
    if (!adminOrOwner) return
    const release = action === 'release'
    if (!(release ? billedWorkspaces : availableWorkspaces).some(({ id }) => id === workspaceId))
      return
    const mutation = release
      ? releaseWorkspaceFromOrganizationMutation
      : assignWorkspaceToOrganizationMutation
    await runAction(`${action}:${workspaceId}`, () =>
      mutation.mutateAsync({ workspaceId, organizationId: teamId })
    )
  }

  const actionFailure = (action: string) =>
    actionError?.action === action ? actionError.message : null
  const portalSignal = useTeamSignal(
    canManageBilling && organization.stripeCustomerId ? teamId : ''
  )
  const failedTier = actionError?.action.startsWith('subscribe:')
    ? actionError.action.slice('subscribe:'.length)
    : null
  return (
    <div className='flex h-full flex-col px-6 py-4'>
      <div className='flex flex-1 flex-col gap-6 overflow-y-auto'>
        <div className='flex items-center justify-between gap-2'>
          <h4 className='truncate font-medium text-sm'>{organization.name}</h4>
          {canManageBilling && Boolean(organization.stripeCustomerId) && (
            <Button
              variant='outline'
              size='sm'
              disabled={isPending}
              onClick={() =>
                void runAction('portal', async () => {
                  const signal = portalSignal.current
                  const { data, error } = await client.subscription.billingPortal({
                    customerType: 'organization',
                    referenceId: teamId,
                    returnUrl: window.location.href,
                    disableRedirect: true,
                  })
                  if (signal?.aborted) return
                  if (!data?.url || !isSafeUrlScheme(data.url))
                    throw new Error(error?.message || copy('errors.actionFailed'))
                  window.location.href = data.url
                })
              }
            >
              {copy('manageBilling')}
            </Button>
          )}
        </div>
        {actionFailure('portal') && (
          <p role='alert' className='text-destructive text-sm'>
            {actionFailure('portal')}
          </p>
        )}
        {billingDisabled ? (
          <p className='text-muted-foreground text-sm'>{copy('billingDisabled')}</p>
        ) : (
          <TeamUsage organizationId={teamId} viewerRole={userRole} />
        )}
        {canShowOrganizationPlans && (
          <div className='space-y-3'>
            <h4 className='font-medium text-sm'>{copy('plans.title')}</h4>
            <BillingPlans
              surface={organizationPlanSurface}
              access={access}
              pending={isPending}
              failedTier={failedTier}
              annual={organizationBillingPayload.billingInterval === 'year'}
              onPurchase={async (tier, annual) => {
                await runAction(`subscribe:${tier.id}`, () =>
                  handleUpgrade(tier, {
                    organizationId: teamId,
                    annual,
                    signal: purchaseSignal.current,
                  })
                )
              }}
            />
            {!organizationPlanSurface.visiblePlanTiers.length && !access.query.isError && (
              <p className='text-muted-foreground text-xs'>{copy('plans.empty')}</p>
            )}
            {failedTier && (
              <p role='alert' className='text-destructive text-xs'>
                {actionError?.message}
              </p>
            )}
          </div>
        )}

        <WorkspaceBilling
          billedWorkspaces={billedWorkspaces}
          availableWorkspaces={availableWorkspaces}
          canManage={adminOrOwner}
          hasOrganizationBilling={organizationSubscriptionTier?.ownerType === 'organization'}
          isLoading={billed.isFetching || available.isFetching}
          isPending={isPending}
          pendingAction={pendingAction}
          error={
            billed.isError || available.isError
              ? copy('errors.loadFailed')
              : actionError?.action.startsWith('assign:') ||
                  actionError?.action.startsWith('release:')
                ? actionError.message
                : null
          }
          onAssignWorkspace={(id) => changeWorkspaceBilling('assign', id)}
          onReleaseWorkspace={(id) => changeWorkspaceBilling('release', id)}
        />
        <TeamMembers
          organization={organization}
          currentUserEmail={session?.user?.email ?? ''}
          isAdminOrOwner={adminOrOwner}
          actionsDisabled={isPending}
          pendingInvitationId={
            pendingAction?.startsWith('cancel:') ? pendingAction.slice('cancel:'.length) : null
          }
          error={actionError?.action.startsWith('cancel:') ? actionError.message : null}
          onRemoveMember={setRemoving}
          onCancelInvitation={async (invitationId: string) => {
            await runAction(`cancel:${invitationId}`, () =>
              cancelInvitationMutation.mutateAsync({
                invitationId,
                orgId: teamId,
              })
            )
          }}
        />

        {adminOrOwner && (
          <MemberInvitationCard
            inviteEmail={inviteEmail}
            setInviteEmail={setInviteEmail}
            isInviting={inviteMutation.isPending}
            actionsDisabled={isPending}
            error={actionFailure('invite')}
            showWorkspaceInvite={showWorkspaceInvite}
            setShowWorkspaceInvite={setShowWorkspaceInvite}
            selectedWorkspaces={selectedWorkspaces}
            userWorkspaces={adminWorkspaces}
            onInviteMember={handleInviteMember}
            onLoadUserWorkspaces={async () => {
              await refetchAdminWorkspaces()
            }}
            onWorkspaceToggle={handleWorkspaceToggle}
            invitedWorkspaceCount={invitedWorkspaceCount}
            billingEnabled={!billingDisabled}
            canInviteMembers={
              billingDisabled || organizationSubscriptionTier?.ownerType === 'organization'
            }
          />
        )}
      </div>

      {/* Team Information Section - pinned to bottom of modal */}
      <div className='mt-6 flex-shrink-0 border-t pt-6'>
        <div className='space-y-3 text-xs'>
          <div className='flex justify-between'>
            <span className='text-muted-foreground'>{copy('teamId')}</span>
            <span className='font-mono'>{organization.id}</span>
          </div>
          <div className='flex justify-between'>
            <span className='text-muted-foreground'>{copy('created')}</span>
            <span>{new Date(organization.createdAt).toLocaleDateString(locale)}</span>
          </div>
          <div className='flex justify-between'>
            <span className='text-muted-foreground'>{copy('yourRole')}</span>
            <span className='font-medium'>
              {roles(userRole === 'owner' || userRole === 'admin' ? userRole : 'member')}
            </span>
          </div>
        </div>
      </div>

      {removing && (leaving || adminOrOwner) && (
        <RemoveMemberDialog
          open
          memberName={
            leaving
              ? copy('yourself')
              : removing.user?.name || removing.user?.email || copy('thisMember')
          }
          isSelfRemoval={leaving}
          isPending={pendingAction === 'remove' || removeMemberMutation.isPending}
          error={actionFailure('remove')}
          onOpenChange={(open) => {
            if (!open) setRemoving(undefined)
          }}
          onConfirmRemove={confirmRemoveMember}
          onCancel={() => setRemoving(undefined)}
        />
      )}
    </div>
  )
}
