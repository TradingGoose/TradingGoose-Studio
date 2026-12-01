'use client'

import { TooltipProvider } from '@/components/ui/tooltip'
import { WorkflowSessionProvider } from '@/lib/yjs/workflow-session-host'
import { WorkspacePermissionsProvider } from '@/app/workspace/[workspaceId]/providers/workspace-permissions-provider'
import { useWorkflowWidgetState } from '@/widgets/hooks/use-workflow-widget-state'
import { ControlBar } from '@/widgets/widgets/editor_workflow/components/control-bar/control-bar'
import { WorkflowRouteProvider } from '@/widgets/widgets/editor_workflow/context/workflow-route-context'

interface WorkflowWidgetControlBarProps {
  workspaceId?: string
  params?: Record<string, unknown> | null
  channelId: string
}

export function WorkflowWidgetControlBar({
  workspaceId,
  params,
  channelId,
}: WorkflowWidgetControlBarProps) {
  const { resolvedWorkflowId } = useWorkflowWidgetState({
    workspaceId,
    params,
  })

  if (!workspaceId || !resolvedWorkflowId) return null

  return (
    <TooltipProvider delay={100}>
      <WorkspacePermissionsProvider workspaceId={workspaceId} inheritUser>
        <WorkflowSessionProvider workspaceId={workspaceId} workflowId={resolvedWorkflowId}>
          <WorkflowRouteProvider
            workspaceId={workspaceId}
            workflowId={resolvedWorkflowId}
            channelId={channelId}
          >
            <ControlBar
              variant='widget'
              className='inline-flex items-center gap-1 whitespace-nowrap'
            />
          </WorkflowRouteProvider>
        </WorkflowSessionProvider>
      </WorkspacePermissionsProvider>
    </TooltipProvider>
  )
}
