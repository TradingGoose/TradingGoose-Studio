'use client'

import { useCallback, useEffect, useState } from 'react'
import { Rocket } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { widgetHeaderIconButtonClassName } from '@/components/widget-header-control'
import { cn } from '@/lib/utils'
import type { WorkspaceUserPermissions } from '@/hooks/use-user-permissions'
import type { WorkflowState } from '@/stores/workflows/workflow/types'
import { DeployModal } from '@/widgets/widgets/editor_workflow/components/control-bar/components'
import { useDeploymentCopy } from '@/widgets/widgets/editor_workflow/copy'

type ControlVariant = 'workspace' | 'widget'

interface DeploymentControlsProps {
  activeWorkflowId: string | null
  isDeployed: boolean
  needsRedeployment: boolean
  setNeedsRedeployment: (value: boolean) => void
  deployedState: WorkflowState | null
  isLoadingDeployedState: boolean
  refetchDeployedState: () => Promise<void>
  refetchDeploymentStatus: () => Promise<boolean>
  userPermissions: WorkspaceUserPermissions
  canEdit: boolean
  variant?: ControlVariant
}

export function DeploymentControls({
  activeWorkflowId,
  isDeployed,
  needsRedeployment,
  setNeedsRedeployment,
  deployedState,
  isLoadingDeployedState,
  refetchDeployedState,
  refetchDeploymentStatus,
  userPermissions,
  canEdit,
  variant = 'workspace',
}: DeploymentControlsProps) {
  const copy = useDeploymentCopy()

  const isPreviousVersionActive = isDeployed && needsRedeployment

  const [isModalOpen, setIsModalOpen] = useState(false)

  const refetchWithErrorHandling = async () => {
    if (!activeWorkflowId) return

    try {
      await refetchDeployedState()
    } catch {}
  }

  const canDeploy = canEdit && userPermissions.canAdmin
  const isDisabled = !canDeploy

  useEffect(() => {
    if (!canDeploy) setIsModalOpen(false)
  }, [canDeploy])

  const handleDeployClick = useCallback(() => {
    if (canDeploy) {
      setIsModalOpen(true)
    }
  }, [canDeploy, setIsModalOpen])

  const getTooltipText = () => {
    if (!canDeploy) {
      return copy.adminPermissionsRequiredToDeployWorkflows
    }
    if (isPreviousVersionActive) {
      return copy.workflowChangesDetected
    }
    if (isDeployed) {
      return copy.deploymentSettings
    }
    return copy.deployWorkflow
  }

  const buttonBaseClass =
    variant === 'widget'
      ? widgetHeaderIconButtonClassName()
      : 'h-12 w-12 rounded-md border bg-card text-card-foreground shadow-xs'

  return (
    <>
      <Tooltip>
        <TooltipTrigger
          render={
            <span className='inline-flex'>
              <Button
                variant='outline'
                onClick={handleDeployClick}
                disabled={isDisabled}
                className={cn(
                  buttonBaseClass,
                  'hover:border-primary hover:bg-primary hover:text-black',
                  'transition-all duration-200',
                  isDeployed && !isPreviousVersionActive && 'text-primary-hover',
                  isPreviousVersionActive && 'border-primary bg-primary-hover/5 text-primary',
                  isDisabled &&
                    'cursor-not-allowed opacity-50 hover:border hover:bg-card hover:text-card-foreground hover:shadow-xs'
                )}
              >
                <Rocket className='h-5 w-5' />
                <span className='sr-only'>{copy.deployApi}</span>
              </Button>
            </span>
          }
        />
        <TooltipContent>{getTooltipText()}</TooltipContent>
      </Tooltip>

      <DeployModal
        open={isModalOpen && canDeploy}
        onOpenChange={setIsModalOpen}
        workflowId={activeWorkflowId}
        isDeployed={isDeployed}
        needsRedeployment={needsRedeployment}
        setNeedsRedeployment={setNeedsRedeployment}
        deployedState={deployedState as WorkflowState}
        isLoadingDeployedState={isLoadingDeployedState}
        refetchDeployedState={refetchWithErrorHandling}
        refetchDeploymentStatus={refetchDeploymentStatus}
      />
    </>
  )
}
