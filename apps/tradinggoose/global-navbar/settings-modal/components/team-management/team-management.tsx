import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Tabs as BaseTabs } from '@base-ui/react/tabs'
import { isSafeUrlScheme } from '@better-auth/core/utils/url'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useLocale, useTranslations } from 'next-intl'
import { Button, Skeleton } from '@/components/ui'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { client, useSession } from '@/lib/auth-client'
import { EMPTY_BILLING_TIER_SUMMARY } from '@/lib/billing/tier-summary'
import type { BillingTierSummary } from '@/lib/billing/types'
import { createLogger } from '@/lib/logs/console/logger'
import { getUserRole, type Member, type Organization } from '@/lib/organization'
import { getOrganizationAccessState, isOrganizationAdminRole } from '@/lib/organization/access'
import { useSubscriptionUpgrade } from '@/lib/subscription/upgrade'
import {
  type OrganizationWorkspaceRecord,
  organizationMutationOptions,
  useAvailableOrganizationBillingWorkspaces,
  useOrganization,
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
  RemoveMemberDialog,
  TeamMembers,
  TeamUsage,
  WorkspaceBilling,
} from './components'
import { TeamProfile } from './team-profile'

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
  const teams = list.data?.organizations ?? []
  const billingEnabled = list.data?.billingEnabled === true
  const { canCreateOrganization } = getOrganizationAccessState({
    billingEnabled,
    hasOrganization: teams.length > 0,
    isOrganizationAdmin: false,
  })
  const previous = useRef('')
  const [choice, select] = useState<string>()
  const selected =
    choice === '' && canCreateOrganization
      ? ''
      : (teams.find(({ id }) => id === choice)?.id ?? teams[0]?.id ?? '')
  useEffect(() => {
    if (list.isSuccess) select(selected)
  }, [list.isSuccess, selected])
  // A refresh error hides the controls but doesn't end the selected team's purchase.
  const purchaseSignal = useTeamSignal(selected)
  const detail = useOrganization(selected)

  const loading = <Skeleton className='mx-6 my-4 h-20' />
  const failed = (
    <p role='alert' className='px-6 py-4 text-destructive'>
      {copy('errors.loadFailed')}
    </p>
  )
  if (list.isLoading) return loading
  if (!list.data) return failed
  const team = teams.find(({ id }) => id === selected)
  const ready = list.isSuccess && (!selected || detail.isSuccess)

  return (
    <div className='flex h-full flex-col'>
      {list.isSuccess && teams.length > 0 && (
        <div className='flex items-center gap-2 px-6 pt-4'>
          <select
            aria-label={copy('selectTeam')}
            className='h-10 min-w-0 flex-1 rounded-md border border-input bg-background px-3 text-sm'
            value={selected}
            onChange={(event) => select(event.target.value)}
          >
            {!selected && (
              <option value='' disabled>
                {copy('selectTeam')}
              </option>
            )}
            {teams.map(({ id, name }) => (
              <option key={id} value={id}>
                {teams.some((team) => team.id !== id && team.name === name)
                  ? `${name} · ${id}`
                  : name}
              </option>
            ))}
          </select>
          {canCreateOrganization && (
            <Button
              aria-label={copy('createTeam')}
              onClick={() => {
                previous.current = selected
                select('')
              }}
              disabled={!selected}
            >
              +
            </Button>
          )}
        </div>
      )}
      {!ready && !detail.isLoading && failed}
      {!selected ? (
        canCreateOrganization ? (
          <TeamProfile
            disabled={!ready}
            onSaved={select}
            onCancel={teams.length ? () => select(previous.current) : undefined}
          />
        ) : (
          <p className='p-6 text-muted-foreground text-sm'>{copy('noTeams')}</p>
        )
      ) : detail.isLoading ? (
        loading
      ) : team && detail.data?.id === selected ? (
        <SelectedTeam
          key={selected}
          organization={detail.data}
          billingEnabled={billingEnabled}
          purchaseSignal={purchaseSignal}
          membershipRole={team.role}
          ready={ready}
        />
      ) : ready ? (
        failed
      ) : null}
    </div>
  )
}

function SelectedTeam({
  organization,
  billingEnabled,
  purchaseSignal,
  membershipRole,
  ready,
}: {
  organization: Organization
  billingEnabled: boolean
  purchaseSignal: RefObject<AbortSignal | undefined>
  membershipRole: string | null
  ready: boolean
}) {
  const { data: session } = useSession()
  const { handleUpgrade } = useSubscriptionUpgrade()
  const locale = useLocale() as LocaleCode
  const copy = useTranslations('workspace.settingsModal.team')
  const queryClient = useQueryClient()

  const teamId = organization.id
  const roles = [membershipRole, getUserRole(organization, session?.user?.email)]
  const adminOrOwner = roles.every(isOrganizationAdminRole)
  const isOrganizationOwner = roles.every((role) => role === 'owner')
  const viewSignal = useTeamSignal(ready ? teamId : '')
  const [editing, setEditing] = useState(false)
  useEffect(() => {
    if (!adminOrOwner) setEditing(false)
  }, [adminOrOwner])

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

  useLayoutEffect(() => {
    if (!ready) {
      actionLockRef.current = false
      setPendingAction(null)
      setActionError(null)
      setRemoving(undefined)
    }
  }, [ready])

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
  const workspaceAction = `workspace:${teamId}:`
  async function changeWorkspaceBilling(workspace: OrganizationWorkspaceRecord) {
    if (!adminOrOwner) return
    const { id: workspaceId, billingOwner } = workspace
    const release = billingOwner.type === 'organization'
    if (!(release ? billedWorkspaces : availableWorkspaces).includes(workspace)) return
    const mutation = release
      ? releaseWorkspaceFromOrganizationMutation
      : assignWorkspaceToOrganizationMutation
    await runAction(`${workspaceAction}${release ? 'release' : 'assign'}:${workspaceId}`, () =>
      mutation.mutateAsync({
        workspaceId,
        organizationId: release ? billingOwner.organizationId : teamId,
      })
    )
  }

  const actionFailure = (action: string) =>
    actionError?.action === action ? actionError.message : null
  const portalSignal = useTeamSignal(
    ready && canManageBilling && organization.stripeCustomerId ? teamId : ''
  )
  const failedTier = actionError?.action.startsWith('subscribe:')
    ? actionError.action.slice('subscribe:'.length)
    : null
  const [tab, setTab] = useState('members')

  if (editing && adminOrOwner) {
    return (
      <TeamProfile
        organization={organization}
        disabled={!ready}
        onCancel={() => setEditing(false)}
        onSaved={() => setEditing(false)}
      />
    )
  }
  if (!ready) return null
  return (
    <Tabs
      className='flex min-h-0 flex-1 flex-col gap-4 px-6 py-4'
      value={tab}
      onValueChange={setTab}
    >
      <div className='flex flex-wrap items-center justify-between gap-2'>
        <TabsList className='max-w-full flex-wrap' aria-label={organization.name}>
          {(['members', 'workspaces', 'billing'] as const).map((name) => (
            <TabsTrigger key={name} value={name}>
              {copy(`tabs.${name}`)}
            </TabsTrigger>
          ))}
        </TabsList>
        {adminOrOwner && (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={<Button variant='outline' size='sm' disabled={isPending} />}
            >
              {copy('actions')}
            </DropdownMenuTrigger>
            <DropdownMenuContent align='end'>
              <DropdownMenuItem onClick={() => setEditing(true)}>
                {copy('editProfile')}
              </DropdownMenuItem>
              {canManageBilling && organization.stripeCustomerId && (
                <DropdownMenuItem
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
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      {actionFailure('portal') && (
        <p role='alert' className='text-destructive text-sm'>
          {actionFailure('portal')}
        </p>
      )}
      <BaseTabs.Panel value='members' keepMounted className='space-y-5 overflow-y-auto'>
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
      </BaseTabs.Panel>
      <BaseTabs.Panel value='workspaces' keepMounted className='overflow-y-auto'>
        {adminOrOwner ? (
          <WorkspaceBilling
            organizationName={organization.name}
            billedWorkspaces={billedWorkspaces}
            availableWorkspaces={availableWorkspaces}
            isLoading={billed.isFetching || available.isFetching}
            isPending={isPending}
            pendingAction={
              pendingAction?.startsWith(workspaceAction)
                ? pendingAction.slice(workspaceAction.length)
                : null
            }
            error={
              billed.isError || available.isError
                ? copy('errors.loadFailed')
                : actionError?.action.startsWith(workspaceAction)
                  ? actionError.message
                  : null
            }
            onAction={changeWorkspaceBilling}
          />
        ) : (
          <p className='text-muted-foreground text-sm'>{copy('workspaceRestricted')}</p>
        )}
      </BaseTabs.Panel>
      <BaseTabs.Panel value='billing' keepMounted className='space-y-5 overflow-y-auto'>
        {billingDisabled ? (
          <p className='text-muted-foreground text-sm'>{copy('billingDisabled')}</p>
        ) : (
          <TeamUsage
            organizationId={teamId}
            viewerRole={isOrganizationOwner ? 'owner' : adminOrOwner ? 'admin' : 'member'}
          />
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
      </BaseTabs.Panel>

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
    </Tabs>
  )
}
