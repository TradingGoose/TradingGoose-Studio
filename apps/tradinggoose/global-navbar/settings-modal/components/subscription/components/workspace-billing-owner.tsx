'use client'

import { useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useTranslations } from 'next-intl'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { useSession } from '@/lib/auth-client'
import type { MemberUsageData } from '@/lib/billing/core/organization'
import { createLogger } from '@/lib/logs/console/logger'
import {
  organizationMutationOptions,
  useAdministeredOrganizations,
  useOrganizationBilling,
} from '@/hooks/queries/organization'
import { type WorkspaceSettingsResponse, workspaceMutationOptions } from '@/hooks/queries/workspace'

const logger = createLogger('WorkspaceBillingOwnerEditor')

interface WorkspaceBillingOwnerEditorProps {
  isLoading: boolean
  workspaceSettings: WorkspaceSettingsResponse | undefined
}

export function WorkspaceBillingOwnerEditor({
  isLoading,
  workspaceSettings,
}: WorkspaceBillingOwnerEditorProps) {
  const copy = useTranslations('workspace.settingsModal.subscription.billingOwner')
  const teamCopy = useTranslations('workspace.settingsModal.team.billing')
  const { data: session } = useSession()
  const workspace = workspaceSettings?.settings?.workspace
  const teamId =
    workspace?.billingOwner.type === 'organization' ? workspace.billingOwner.organizationId : null
  const canAssign = !teamId && !!session?.user?.id && workspace?.ownerId === session.user.id
  const { organizations } = useAdministeredOrganizations({ enabled: canAssign })
  const { data, isError, isPlaceholderData } = useOrganizationBilling(teamId ?? '')
  const billing = !isError && !isPlaceholderData && data?.organizationId === teamId ? data : null
  const [failure, setFailure] = useState<{ source: string; message: string } | null>(null)
  const changeLockRef = useRef(false)
  const queryClient = useQueryClient()
  const updateWorkspaceSettings = useMutation(workspaceMutationOptions.updateSettings(queryClient))

  const changeOrganizationBilling = useMutation(
    teamId
      ? organizationMutationOptions.releaseWorkspace(queryClient)
      : organizationMutationOptions.assignWorkspace(queryClient)
  )
  const isPending = updateWorkspaceSettings.isPending || changeOrganizationBilling.isPending

  if (!workspace || workspace.permissions !== 'admin' || !session?.user?.id) return null

  const owner = workspace.billingOwner
  const isTeamAdmin = billing?.userRole === 'owner' || billing?.userRole === 'admin'
  const currentValue =
    owner.type === 'organization' ? `organization:${teamId}` : `user:${owner.userId}`
  const source = `${workspace.id}:${currentValue}`
  const error = failure?.source === source ? failure.message : null
  const items: { value: string; label: string; disabled?: boolean }[] = []
  if (owner.type === 'organization') {
    items.push({ value: currentValue, label: billing?.organizationName || copy('organization') })
    if (isTeamAdmin) {
      const creator = billing.members?.find(
        (member: MemberUsageData) => member.userId === workspace.ownerId
      )
      items.push({
        value: `user:${workspace.ownerId}`,
        label: creator?.userName
          ? `${teamCopy('returnToOwner')} · ${creator.userName}`
          : teamCopy('returnToOwner'),
      })
    }
  } else {
    for (const user of workspaceSettings?.permissions?.users ?? []) {
      if (user.permissionType === 'admin')
        items.push({ value: `user:${user.userId}`, label: user.name || user.email || user.userId })
    }
    if (!items.some((item) => item.value === currentValue))
      items.push({ value: currentValue, label: owner.userId, disabled: true })
    if (canAssign) {
      for (const team of organizations) {
        const duplicate = organizations.some(({ name, id }) => name === team.name && id !== team.id)
        items.push({
          value: `organization:${team.id}`,
          label: duplicate ? `${team.name} · ${team.id}` : team.name,
        })
      }
    }
  }

  const handleChange = async (value: string) => {
    if (value === currentValue || changeLockRef.current || isPending) return
    if (!items.some((item) => item.value === value && !item.disabled)) {
      setFailure({ source, message: copy('invalidSelection') })
      return
    }

    changeLockRef.current = true
    setFailure(null)

    try {
      if (teamId || value.startsWith('organization:')) {
        await changeOrganizationBilling.mutateAsync({
          workspaceId: workspace.id,
          organizationId: teamId ?? value.slice('organization:'.length),
        })
        return
      }

      await updateWorkspaceSettings.mutateAsync({
        workspaceId: workspace.id,
        billingOwner: { type: 'user', userId: value.slice('user:'.length) },
      })
    } catch (cause) {
      logger.error('Failed to update workspace billing owner', {
        error: cause,
        workspaceId: workspace.id,
      })
      setFailure({ source, message: copy('failedToUpdate') })
    } finally {
      changeLockRef.current = false
    }
  }

  return (
    <div className='space-y-3 rounded-sm border bg-background p-4 shadow-xs'>
      <div className='space-y-1'>
        <h4 id='workspace-billing-owner-title' className='font-medium text-sm'>
          {copy('title')}
        </h4>
        {!teamId && <p className='text-muted-foreground text-xs'>{copy('description')}</p>}
      </div>

      {error ? (
        <Alert role='alert' variant='destructive' className='rounded-sm'>
          <AlertTitle>{copy('error')}</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      <div className='space-y-2'>
        <Select
          value={currentValue}
          items={items}
          onValueChange={(value) => {
            if (value !== null) void handleChange(value)
          }}
          disabled={isLoading || isPending || (owner.type === 'organization' && !isTeamAdmin)}
        >
          <SelectTrigger
            id='workspace-billing-owner'
            aria-labelledby='workspace-billing-owner-title'
            className='rounded-sm'
            aria-busy={isPending || undefined}
          >
            <SelectValue placeholder={copy('selectPlaceholder')} />
          </SelectTrigger>
          <SelectContent>
            {items.map(({ value, label, disabled }) => (
              <SelectItem key={value} value={value} disabled={disabled}>
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {isPending ? (
          <p role='status' className='text-muted-foreground text-xs'>
            {copy('updating')}
          </p>
        ) : null}
        {!teamId && <p className='text-muted-foreground text-xs'>{copy('billingNotice')}</p>}
      </div>
    </div>
  )
}
