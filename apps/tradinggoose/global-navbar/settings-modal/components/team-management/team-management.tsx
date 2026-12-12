import { useCallback, useEffect, useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { UsersRound } from 'lucide-react'
import { useLocale, useTranslations } from 'next-intl'
import { flushSync } from 'react-dom'
import { Button, Input, Skeleton } from '@/components/ui'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { useSession } from '@/lib/auth-client'
import { openBillingPortal } from '@/lib/billing/billing-portal'
import type { PublicBillingTierDisplay } from '@/lib/billing/public-catalog'
import { EMPTY_BILLING_TIER_SUMMARY } from '@/lib/billing/tier-summary'
import type { BillingTierSummary } from '@/lib/billing/types'
import { createLogger } from '@/lib/logs/console/logger'
import { calculateSeatUsage, getUserRole } from '@/lib/organization/utils'
import { useSubscriptionUpgrade } from '@/lib/subscription/upgrade'
import {
  organizationMutationOptions,
  useAvailableOrganizationBillingWorkspaces,
  useOrganization,
  useOrganizationBilling,
  useOrganizationBillingWorkspaces,
  useOrganizations,
} from '@/hooks/queries/organization'
import { usePrivateTierAccessForm } from '@/hooks/queries/private-tier-access'
import { usePublicBillingCatalog } from '@/hooks/queries/public-billing-catalog'
import { formatUsd } from '@/i18n/formatters'
import type { LocaleCode } from '@/i18n/utils'
import { PlanCard } from '../subscription/components'
import {
  getSubscriptionSurfaceState,
  mergeAccessibleBillingTiers,
} from '../subscription/subscription-permissions'
import {
  MemberInvitationCard,
  RemoveMemberDialog,
  TeamMembers,
  TeamSeats,
  TeamSeatsOverview,
  TeamUsage,
  WorkspaceBilling,
} from './components'
import { TeamProfile } from './team-profile'

const logger = createLogger('TeamManagement')

type TeamSubscriptionData = {
  id: string
  billingEnabled?: boolean
  isPaid: boolean
  status: string
  seats?: number
  referenceId: string
  metadata: any
  stripeSubscriptionId: string | null
  periodEnd?: number | Date
  cancelAtPeriodEnd: boolean
  tier: BillingTierSummary | null
  usage: {
    current: number
    limit: number
    percentUsed: number
    isWarning: boolean
    isExceeded: boolean
    billingPeriodStart: Date | null
    billingPeriodEnd: Date | null
    lastPeriodCost: number
    lastPeriodCopilotCost: number
    copilotCost: number
  }
  billingBlocked?: boolean
}

export function TeamManagement() {
  const { data, isPending, error } = useOrganizations()
  const { data: session } = useSession()
  const copy = useTranslations('workspace.settingsModal.team')
  const [selectedId, setSelectedId] = useState('')
  const [creating, setCreating] = useState(false)
  const createButtonRef = useRef<HTMLButtonElement>(null)
  const organizations = data?.organizations ?? []
  const selected =
    organizations.find((org) => org.id === selectedId)?.id ?? organizations[0]?.id ?? ''
  if (!creating && (isPending || error))
    return (
      <div className='p-6'>
        {error ? (
          <p role='alert'>{copy('errors.loadFailed')}</p>
        ) : (
          <Skeleton className='h-48 w-full' role='status' aria-label={copy('loading')} />
        )}
      </div>
    )
  const createButton = (
    <Button ref={createButtonRef} onClick={() => setCreating(true)} disabled={creating}>
      {copy('profile.create')}
    </Button>
  )
  if (!selected && !creating)
    return (
      <Empty className='min-h-72'>
        <EmptyHeader>
          <EmptyMedia variant='icon'>
            <UsersRound aria-hidden='true' />
          </EmptyMedia>
          <EmptyTitle>{copy('empty.title')}</EmptyTitle>
          <EmptyDescription>{copy('empty.description')}</EmptyDescription>
        </EmptyHeader>
        <EmptyContent>{createButton}</EmptyContent>
      </Empty>
    )
  return (
    <div className='flex flex-col'>
      <div className='flex gap-2 px-6 pt-4'>
        <Select
          value={selected}
          onValueChange={(id) => setSelectedId(id ?? '')}
          disabled={creating || !selected}
        >
          <SelectTrigger aria-label={copy('selectTeam')}>
            <SelectValue>
              {organizations.find((org) => org.id === selected)?.name ?? copy('selectTeam')}
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            {organizations.map((org) => (
              <SelectItem key={org.id} value={org.id}>
                {org.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {createButton}
      </div>
      {creating ? (
        <TeamProfile
          suggestedName={copy('defaultTeamName', { name: session?.user?.name ?? '' })}
          onClose={() => {
            flushSync(() => setCreating(false))
            createButtonRef.current?.focus()
          }}
          onCreated={setSelectedId}
        />
      ) : (
        <SelectedTeam key={selected} organizationId={selected} />
      )}
    </div>
  )
}

function SelectedTeam({ organizationId }: { organizationId: string }) {
  const billingController = useRef<AbortController | null>(null)
  const actionsButtonRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const controller = new AbortController()
    billingController.current = controller
    return () => controller.abort()
  }, [organizationId])
  const { data: session } = useSession()
  const { handleUpgrade } = useSubscriptionUpgrade()
  const locale = useLocale() as LocaleCode
  const copy = useTranslations('workspace.settingsModal.team')
  const privateAccessCopy = useTranslations('workspace.settingsModal.subscription.privateAccess')
  const queryClient = useQueryClient()

  const { data: organizationsData } = useOrganizations()
  const { data: organization, isLoading, error: orgError } = useOrganization(organizationId)
  const displayOrganization = organization?.id === organizationId ? organization : null
  const activeOrgId = organizationId
  const [tab, setTab] = useState('billing')
  const [editing, setEditing] = useState(false)
  const userRole = getUserRole(displayOrganization, session?.user?.email)
  const adminOrOwner = userRole === 'owner' || userRole === 'admin'
  const isOrganizationOwner = userRole === 'owner'

  const {
    data: organizationBillingData,
    isLoading: isLoadingOrganizationBilling,
    isPlaceholderData: isOrganizationBillingPlaceholder,
    error: organizationBillingError,
  } = useOrganizationBilling(activeOrgId || '')
  const { data: publicBillingCatalog, isLoading: isLoadingPublicBillingCatalog } =
    usePublicBillingCatalog()
  const {
    accessCode,
    errorCode: privateAccessErrorCode,
    mutation: privateTierAccessMutation,
    onChange: onPrivateTierAccessCodeChange,
    onSubmit: handlePrivateTierAccess,
    query: privateTierAccess,
  } = usePrivateTierAccessForm()

  const inviteMutation = useMutation(organizationMutationOptions.inviteMember(queryClient, locale))
  const removeMemberMutation = useMutation(organizationMutationOptions.removeMember(queryClient))
  const updateSeatsMutation = useMutation(organizationMutationOptions.updateSeats(queryClient))
  const roleMutation = useMutation(organizationMutationOptions.updateRole(queryClient))
  const assignWorkspaceToOrganizationMutation = useMutation(
    organizationMutationOptions.assignWorkspace(queryClient)
  )
  const cancelInvitationMutation = useMutation(
    organizationMutationOptions.cancelInvitation(queryClient)
  )
  const releaseWorkspaceFromOrganizationMutation = useMutation(
    organizationMutationOptions.releaseWorkspace(queryClient)
  )
  const {
    data: organizationBillingWorkspaces = [],
    isLoading: isLoadingOrganizationBillingWorkspaces,
    refetch: refetchOrganizationWorkspaces,
  } = useOrganizationBillingWorkspaces(activeOrgId || '', Boolean(activeOrgId && adminOrOwner))
  const {
    data: availableOrganizationBillingWorkspaces = [],
    isLoading: isLoadingAvailableOrganizationBillingWorkspaces,
  } = useAvailableOrganizationBillingWorkspaces(
    activeOrgId || '',
    Boolean(activeOrgId && adminOrOwner)
  )

  const [invitedWorkspaceCount, setInvitedWorkspaceCount] = useState<number | null>(null)
  const [inviteEmail, setInviteEmail] = useState('')
  const [showWorkspaceInvite, setShowWorkspaceInvite] = useState(false)
  const [selectedWorkspaces, setSelectedWorkspaces] = useState<
    Array<{ workspaceId: string; permission: string }>
  >([])
  const [removeMemberDialog, setRemoveMemberDialog] = useState<{
    open: boolean
    memberId: string
    memberName: string
    isSelfRemoval?: boolean
  }>({ open: false, memberId: '', memberName: '' })
  const [seatSelection, setSeatSelection] = useState<{
    tier: PublicBillingTierDisplay
    organizationId: string
  } | null>(null)
  const [isAddSeatDialogOpen, setIsAddSeatDialogOpen] = useState(false)
  const [newSeatCount, setNewSeatCount] = useState(1)
  const [pendingAction, setPendingAction] = useState<string | null>(null)
  const [actionError, setActionError] = useState<{ action: string; message: string } | null>(null)
  const actionLockRef = useRef(false)

  const isPending =
    Boolean(pendingAction) ||
    inviteMutation.isPending ||
    removeMemberMutation.isPending ||
    updateSeatsMutation.isPending ||
    roleMutation.isPending ||
    assignWorkspaceToOrganizationMutation.isPending ||
    cancelInvitationMutation.isPending ||
    releaseWorkspaceFromOrganizationMutation.isPending

  const runAction = useCallback(
    async (action: string, operation: () => Promise<unknown>) => {
      if (actionLockRef.current || isPending) return false

      actionLockRef.current = true
      setPendingAction(action)
      setActionError(null)
      try {
        await operation()
        return true
      } catch (cause) {
        logger.error('Organization action failed', { action }, cause)
        setActionError({ action, message: copy('errors.actionFailed') })
        return false
      } finally {
        actionLockRef.current = false
        setPendingAction(null)
      }
    },
    [isPending, copy]
  )

  const organizationBillingPayload =
    organizationBillingData?.organizationId === activeOrgId ? organizationBillingData : null
  const organizationBillingPending =
    isLoadingOrganizationBilling || Boolean(activeOrgId && isOrganizationBillingPlaceholder)
  const organizationSubscriptionTier = organizationBillingPayload?.subscriptionTier ?? null
  const organizationSubscriptionData: TeamSubscriptionData | null = organizationBillingPayload
    ? {
        id: organizationBillingPayload.organizationId,
        billingEnabled: organizationBillingPayload.billingEnabled,
        isPaid: Boolean(organizationSubscriptionTier),
        status: organizationBillingPayload.subscriptionStatus,
        seats: organizationBillingPayload.totalSeats,
        referenceId: organizationBillingPayload.organizationId,
        metadata: null,
        stripeSubscriptionId: null,
        periodEnd: organizationBillingPayload.billingPeriodEnd
          ? new Date(organizationBillingPayload.billingPeriodEnd)
          : undefined,
        cancelAtPeriodEnd: false,
        tier: organizationSubscriptionTier,
        usage: {
          current: organizationBillingPayload.totalCurrentUsage,
          limit: organizationBillingPayload.totalUsageLimit,
          percentUsed:
            organizationBillingPayload.totalUsageLimit > 0
              ? (organizationBillingPayload.totalCurrentUsage /
                  organizationBillingPayload.totalUsageLimit) *
                100
              : 0,
          isWarning:
            organizationBillingPayload.totalUsageLimit > 0 &&
            (organizationBillingPayload.totalCurrentUsage /
              organizationBillingPayload.totalUsageLimit) *
              100 >=
              organizationBillingPayload.warningThresholdPercent,
          isExceeded:
            organizationBillingPayload.totalUsageLimit > 0 &&
            organizationBillingPayload.totalCurrentUsage >=
              organizationBillingPayload.totalUsageLimit,
          billingPeriodStart: organizationBillingPayload.billingPeriodStart
            ? new Date(organizationBillingPayload.billingPeriodStart)
            : null,
          billingPeriodEnd: organizationBillingPayload.billingPeriodEnd
            ? new Date(organizationBillingPayload.billingPeriodEnd)
            : null,
          lastPeriodCost: organizationBillingPayload.lastPeriodCost ?? 0,
          lastPeriodCopilotCost: organizationBillingPayload.lastPeriodCopilotCost ?? 0,
          copilotCost: organizationBillingPayload.currentPeriodCopilotCost ?? 0,
        },
        billingBlocked: organizationBillingPayload.billingBlocked,
      }
    : null
  const subscriptionData = organizationSubscriptionData
  const currentTier = subscriptionData?.tier ?? null
  const billingEnabled =
    organizationBillingPayload?.billingEnabled ??
    organizationsData?.billingData?.data?.billingEnabled ??
    true
  const canOpenBillingPortal = Boolean(
    billingEnabled &&
      isOrganizationOwner &&
      displayOrganization &&
      'stripeCustomerId' in displayOrganization &&
      displayOrganization.stripeCustomerId
  )
  const availableOrganizationTiers = mergeAccessibleBillingTiers(
    publicBillingCatalog?.publicTiers,
    privateTierAccess.data?.privateTiers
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
  const organizationPlanTiers = organizationPlanSurface.visiblePlanTiers
  const visibleTab = tab === 'workspaces' && !adminOrOwner ? 'members' : tab
  const isLoadingSubscription = organizationBillingPending
  const isAdjustableSeatTier =
    billingEnabled &&
    currentTier?.ownerType === 'organization' &&
    currentTier.seatMode === 'adjustable'
  const seatPriceUsd = currentTier?.monthlyPriceUsd ?? 0
  const organizationPlanCatalogPending =
    isLoadingPublicBillingCatalog || privateTierAccess.isLoading
  const canShowOrganizationPlans = Boolean(
    billingEnabled &&
      isOrganizationOwner &&
      !organizationBillingPending &&
      !organizationBillingError &&
      !organizationPlanCatalogPending &&
      organizationBillingPayload
  )
  const showOrganizationBillingError = Boolean(
    billingEnabled && adminOrOwner && !organizationBillingPending && organizationBillingError
  )

  const usedSeats = calculateSeatUsage(displayOrganization)
  const hasOrganizationBilling = !billingEnabled || Boolean(organizationSubscriptionTier)
  const seatLimited = billingEnabled && hasOrganizationBilling
  const inviteUnavailableMessage =
    displayOrganization && !hasOrganizationBilling ? copy('inviteUnavailableMessage') : null

  const handleInviteMember = useCallback(async () => {
    if (!session?.user || !activeOrgId || !inviteEmail.trim()) return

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
        orgId: activeOrgId,
        workspaceInvitations,
      })
    )
    if (succeeded) {
      setInvitedWorkspaceCount(workspaceInvitations?.length ?? 0)
      setTimeout(() => setInvitedWorkspaceCount(null), 3000)
      setInviteEmail('')
      setSelectedWorkspaces([])
      setShowWorkspaceInvite(false)
    }
  }, [session?.user?.id, activeOrgId, inviteEmail, selectedWorkspaces, inviteMutation, runAction])

  const handleWorkspaceToggle = useCallback((workspaceId: string, permission: string) => {
    setSelectedWorkspaces((prev) => {
      const exists = prev.find((w) => w.workspaceId === workspaceId)

      if (!permission || permission === '') {
        return prev.filter((w) => w.workspaceId !== workspaceId)
      }

      if (exists) {
        return prev.map((w) => (w.workspaceId === workspaceId ? { ...w, permission } : w))
      }

      return [...prev, { workspaceId, permission }]
    })
  }, [])

  const handleRemoveMember = useCallback(
    async (member: any) => {
      if (!session?.user || !activeOrgId) return

      if (!member.user?.id) {
        logger.error('Member object missing user ID', { member })
        return
      }

      const isLeavingSelf = member.user?.email === session.user.email
      const displayName = isLeavingSelf
        ? copy('yourself')
        : member.user?.name || member.user?.email || copy('thisMember')

      setRemoveMemberDialog({
        open: true,
        memberId: member.user.id,
        memberName: displayName,
        isSelfRemoval: isLeavingSelf,
      })
    },
    [session?.user, activeOrgId, copy]
  )

  const confirmRemoveMember = useCallback(async () => {
    const { memberId } = removeMemberDialog
    if (!session?.user || !activeOrgId || !memberId) return

    const succeeded = await runAction('remove', () =>
      removeMemberMutation.mutateAsync({
        memberId,
        orgId: activeOrgId,
      })
    )
    if (succeeded) {
      setRemoveMemberDialog({
        open: false,
        memberId: '',
        memberName: '',
      })
    }
  }, [removeMemberDialog.memberId, session?.user?.id, activeOrgId, removeMemberMutation, runAction])

  const handleReduceSeats = useCallback(async () => {
    if (!session?.user || !activeOrgId || !subscriptionData) return
    if (
      subscriptionData.tier?.ownerType !== 'organization' ||
      subscriptionData.tier?.seatMode !== 'adjustable'
    ) {
      return
    }

    const currentSeats = subscriptionData.seats || 0
    if (currentSeats <= 1) return

    if (usedSeats.used >= currentSeats) return

    await runAction('reduce-seats', () =>
      updateSeatsMutation.mutateAsync({
        orgId: activeOrgId,
        seats: currentSeats - 1,
      })
    )
  }, [
    session?.user?.id,
    activeOrgId,
    subscriptionData,
    usedSeats.used,
    updateSeatsMutation,
    runAction,
  ])

  const handleAddSeatDialog = useCallback(() => {
    if (
      subscriptionData &&
      subscriptionData.tier?.ownerType === 'organization' &&
      subscriptionData.tier?.seatMode === 'adjustable'
    ) {
      setNewSeatCount((subscriptionData.seats || 1) + 1)
      setIsAddSeatDialogOpen(true)
    }
  }, [subscriptionData])

  const confirmAddSeats = useCallback(
    async (selectedSeats?: number) => {
      if (
        !subscriptionData ||
        !activeOrgId ||
        subscriptionData.tier?.ownerType !== 'organization' ||
        subscriptionData.tier?.seatMode !== 'adjustable'
      ) {
        return
      }

      const seatsToUse = selectedSeats || newSeatCount
      const succeeded = await runAction('update-seats', () =>
        updateSeatsMutation.mutateAsync({
          orgId: activeOrgId,
          seats: seatsToUse,
        })
      )
      if (succeeded) {
        setIsAddSeatDialogOpen(false)
      }
    },
    [subscriptionData, activeOrgId, newSeatCount, updateSeatsMutation, runAction]
  )

  const handleAssignWorkspaceBilling = useCallback(
    async (workspaceId: string) => {
      if (!activeOrgId) {
        return
      }

      await runAction(`assign:${workspaceId}`, () =>
        assignWorkspaceToOrganizationMutation.mutateAsync({
          organizationId: activeOrgId,
          workspaceId,
        })
      )
    },
    [activeOrgId, assignWorkspaceToOrganizationMutation, runAction]
  )

  const handleReleaseWorkspaceBilling = useCallback(
    async (workspaceId: string) => {
      if (!activeOrgId) {
        return
      }

      await runAction(`release:${workspaceId}`, () =>
        releaseWorkspaceFromOrganizationMutation.mutateAsync({
          organizationId: activeOrgId,
          workspaceId,
        })
      )
    },
    [activeOrgId, releaseWorkspaceFromOrganizationMutation, runAction]
  )

  const purchaseTier = async (tier: PublicBillingTierDisplay, seats?: number) => {
    if (!activeOrgId) return
    if (tier.seatMode === 'adjustable' && seats === undefined) {
      setSeatSelection({ tier, organizationId: activeOrgId })
      return
    }
    const succeeded = await runAction(`subscribe:${tier.id}`, () =>
      handleUpgrade(tier, {
        organizationId: activeOrgId,
        seats,
        signal: billingController.current?.signal,
      })
    )
    if (succeeded) setSeatSelection(null)
  }

  const actionFailure = (action: string) =>
    actionError?.action === action ? actionError.message : null
  const handleOpenBillingPortal = () =>
    runAction('portal', () => openBillingPortal(organizationId, billingController.current?.signal))
  if (!displayOrganization)
    return (
      <div className='p-6'>
        {orgError ? (
          <p role='alert'>{copy('errors.loadFailed')}</p>
        ) : (
          <Skeleton className='h-20 w-full' />
        )}
      </div>
    )
  if (editing)
    return (
      <TeamProfile
        organization={displayOrganization}
        suggestedName=''
        onClose={() => {
          flushSync(() => setEditing(false))
          actionsButtonRef.current?.focus()
        }}
      />
    )

  return (
    <div className='flex flex-col px-6 pt-4 pb-4'>
      <div className='mb-4 flex flex-wrap items-center justify-between gap-2'>
        <Tabs
          className='max-w-full'
          value={visibleTab}
          onValueChange={(value) => setTab(String(value))}
        >
          <TabsList className='flex-wrap'>
            <TabsTrigger value='members'>{copy('tabs.members')}</TabsTrigger>
            {adminOrOwner && (
              <TabsTrigger value='workspaces'>{copy('tabs.workspaces')}</TabsTrigger>
            )}
            <TabsTrigger value='billing'>{copy('tabs.billing')}</TabsTrigger>
          </TabsList>
        </Tabs>
        {adminOrOwner && (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button ref={actionsButtonRef} variant='outline' aria-label={copy('actions')}>
                  {copy('actions')}
                </Button>
              }
            />
            <DropdownMenuContent>
              {canOpenBillingPortal && (
                <DropdownMenuItem
                  disabled={isPending}
                  onClick={() => void handleOpenBillingPortal()}
                >
                  {copy('manageBilling')}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onClick={() => setEditing(true)}>
                {copy('profile.edit')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      <div className='flex flex-col gap-6'>
        {visibleTab === 'billing' && (
          <>
            {/* Team Usage Overview */}
            <TeamUsage
              organizationId={organizationId}
              isOrganizationOwner={isOrganizationOwner}
              onResolvePayment={
                canOpenBillingPortal ? () => void handleOpenBillingPortal() : undefined
              }
            />

            {canShowOrganizationPlans ? (
              <div className='space-y-3 rounded-sm border bg-background p-4 shadow-xs'>
                <div>
                  <h4 className='font-medium text-sm'>{copy('plans.title')}</h4>
                  <p className='mt-1 text-muted-foreground text-xs'>{copy('plans.description')}</p>
                </div>

                <label
                  htmlFor='organization-private-tier-access-code'
                  className='font-medium text-sm'
                >
                  {privateAccessCopy('label')}
                </label>
                <form className='flex gap-2' onSubmit={handlePrivateTierAccess}>
                  <Input
                    id='organization-private-tier-access-code'
                    className='min-w-0 flex-1'
                    value={accessCode}
                    placeholder={privateAccessCopy('placeholder')}
                    autoComplete='off'
                    onChange={(event) => onPrivateTierAccessCodeChange(event.target.value)}
                  />
                  <Button
                    type='submit'
                    disabled={!accessCode.trim() || privateTierAccessMutation.isPending}
                  >
                    {privateAccessCopy('validate')}
                  </Button>
                </form>
                {privateAccessErrorCode ? (
                  <p role='alert' className='text-destructive text-xs'>
                    {privateAccessCopy(`errors.${privateAccessErrorCode}`)}
                  </p>
                ) : privateTierAccessMutation.isSuccess ? (
                  <p role='status' className='text-muted-foreground text-xs'>
                    {privateAccessCopy('success')}
                  </p>
                ) : null}

                {organizationPlanTiers.length > 0 ? (
                  <div className='flex flex-wrap gap-2'>
                    {organizationPlanTiers.map((tier) => (
                      <PlanCard
                        key={tier.id}
                        name={tier.displayName}
                        price={formatUsd(locale, tier.monthlyPriceUsd ?? tier.yearlyPriceUsd ?? 0)}
                        priceSubtext={copy(
                          tier.monthlyPriceUsd !== null ? 'plans.monthly' : 'plans.yearly'
                        )}
                        features={tier.pricingFeatures}
                        isCurrent={tier.id === organizationPlanSurface.currentTier?.id}
                        buttonText={
                          tier.id === organizationPlanSurface.currentTier?.id
                            ? copy('plans.current')
                            : copy('plans.choose')
                        }
                        buttonDisabled={
                          isPending || !organizationPlanSurface.canManageOrganizationPlan
                        }
                        onButtonClick={() => void purchaseTier(tier)}
                      />
                    ))}
                  </div>
                ) : privateTierAccess.isError ? null : (
                  <p className='text-muted-foreground text-xs'>{copy('plans.empty')}</p>
                )}
                {actionError?.action.startsWith('subscribe:') ? (
                  <p role='alert' className='text-destructive text-xs'>
                    {actionError.message}
                  </p>
                ) : null}
              </div>
            ) : null}

            {showOrganizationBillingError ? (
              <p role='alert' className='text-destructive text-xs'>
                {copy('errors.loadOrganizationBilling')}
              </p>
            ) : null}

            {/* Team Seats Overview */}
            {isOrganizationOwner && isAdjustableSeatTier && (
              <TeamSeatsOverview
                subscriptionData={subscriptionData}
                isLoadingSubscription={isLoadingSubscription}
                usedSeats={usedSeats.used}
                isLoading={isLoading}
                actionsDisabled={isPending}
                isReducing={pendingAction === 'reduce-seats'}
                error={actionFailure('reduce-seats')}
                onReduceSeats={handleReduceSeats}
                onAddSeatDialog={handleAddSeatDialog}
              />
            )}
          </>
        )}
        {visibleTab === 'members' && (
          <>
            <TeamMembers
              organization={displayOrganization}
              currentUserEmail={session?.user?.email ?? ''}
              isAdminOrOwner={adminOrOwner}
              actionsDisabled={isPending}
              pendingInvitationId={
                pendingAction?.startsWith('cancel:') ? pendingAction.slice('cancel:'.length) : null
              }
              error={
                actionFailure('role') ||
                (actionError?.action.startsWith('cancel:') ? actionError.message : null)
              }
              onChangeRole={(userId, role) =>
                runAction('role', () =>
                  roleMutation.mutateAsync({ orgId: organizationId, userId, role })
                )
              }
              onRemoveMember={handleRemoveMember}
              onCancelInvitation={async (invitationId: string) => {
                if (!displayOrganization?.id) return
                await runAction(`cancel:${invitationId}`, () =>
                  cancelInvitationMutation.mutateAsync({
                    invitationId,
                    orgId: displayOrganization.id,
                  })
                )
              }}
            />
            {/* Member Invitation Card */}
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
                userWorkspaces={organizationBillingWorkspaces}
                onInviteMember={handleInviteMember}
                onLoadUserWorkspaces={async () => {
                  await refetchOrganizationWorkspaces()
                }}
                onWorkspaceToggle={handleWorkspaceToggle}
                invitedWorkspaceCount={invitedWorkspaceCount}
                canInviteMembers={hasOrganizationBilling}
                inviteUnavailableMessage={inviteUnavailableMessage}
                seatLimited={seatLimited}
                availableSeats={Math.max(0, (subscriptionData?.seats || 0) - usedSeats.used)}
              />
            )}
          </>
        )}
        {visibleTab === 'workspaces' && (
          <WorkspaceBilling
            billedWorkspaces={organizationBillingWorkspaces}
            availableWorkspaces={availableOrganizationBillingWorkspaces}
            hasOrganizationBilling={hasOrganizationBilling}
            isLoading={
              isLoadingOrganizationBillingWorkspaces ||
              isLoadingAvailableOrganizationBillingWorkspaces
            }
            isPending={isPending}
            pendingAction={pendingAction}
            error={
              pendingAction?.startsWith('assign:') || pendingAction?.startsWith('release:')
                ? null
                : actionError?.action.startsWith('assign:') ||
                    actionError?.action.startsWith('release:')
                  ? actionError.message
                  : null
            }
            onAssignWorkspace={handleAssignWorkspaceBilling}
            onReleaseWorkspace={handleReleaseWorkspaceBilling}
          />
        )}
        {actionError && (
          <p role='alert' className='text-destructive text-sm'>
            {actionError.message}
          </p>
        )}
      </div>

      <RemoveMemberDialog
        open={removeMemberDialog.open}
        memberName={removeMemberDialog.memberName}
        isSelfRemoval={removeMemberDialog.isSelfRemoval}
        isPending={pendingAction === 'remove' || removeMemberMutation.isPending}
        error={actionFailure('remove')}
        onOpenChange={(open: boolean) => {
          if (!open) {
            setRemoveMemberDialog((prev) => (prev.open ? { ...prev, open: false } : prev))
          }
        }}
        onConfirmRemove={confirmRemoveMember}
        onCancel={() =>
          setRemoveMemberDialog({
            open: false,
            memberId: '',
            memberName: '',
            isSelfRemoval: false,
          })
        }
      />

      {seatSelection &&
        seatSelection.organizationId === activeOrgId &&
        canShowOrganizationPlans && (
          <TeamSeats
            open
            tier={seatSelection.tier}
            usedSeats={organizationBillingPayload?.usedSeats}
            onOpenChange={() => setSeatSelection(null)}
            isLoading={isPending}
            error={actionFailure(`subscribe:${seatSelection.tier.id}`)}
            onConfirm={(seats) => purchaseTier(seatSelection.tier, seats)}
          />
        )}
      {isAddSeatDialogOpen && isOrganizationOwner && isAdjustableSeatTier && (
        <TeamSeats
          open
          onOpenChange={setIsAddSeatDialogOpen}
          tier={currentTier}
          usedSeats={usedSeats.used}
          currentSeats={subscriptionData?.seats || 1}
          initialSeats={newSeatCount}
          isLoading={pendingAction === 'update-seats' || updateSeatsMutation.isPending}
          error={actionFailure('update-seats')}
          onConfirm={confirmAddSeats}
          showCostBreakdown
          isCancelledAtPeriodEnd={subscriptionData?.cancelAtPeriodEnd}
        />
      )}
    </div>
  )
}
