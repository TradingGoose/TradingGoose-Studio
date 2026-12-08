'use client'

import { useCallback, useRef } from 'react'
import { WorkflowFieldBinding } from '@/lib/yjs/use-workflow-doc'
import type { SubBlockConfig } from '@/blocks/types'
import { toToolInputValue, toToolParamValue } from '@/tools/params'
import { CheckboxList } from '@/widgets/widgets/editor_workflow/components/workflow-block/components/sub-block/components/checkbox-list'
import { SubBlock } from '@/widgets/widgets/editor_workflow/components/workflow-block/components/sub-block/sub-block'
import { useWorkflowInspectorCopy } from '@/widgets/widgets/editor_workflow/copy'

interface ToolSubBlockRendererProps {
  blockId: string
  subBlock: SubBlockConfig & { canonicalParamId: string }
  toolParams: Record<string, any> | undefined
  contextValues: Record<string, any> | undefined
  onParamChange: (paramId: string, value: any) => void
  isConnecting: boolean
  disabled: boolean
}

const getCheckboxListOptions = (subBlock: SubBlockConfig) =>
  subBlock.type === 'checkbox-list' && Array.isArray(subBlock.options)
    ? (subBlock.options as { label: string; id: string }[])
    : null

export function ToolSubBlockRenderer({
  blockId,
  subBlock,
  toolParams,
  contextValues,
  onParamChange,
  isConnecting,
  disabled,
}: ToolSubBlockRendererProps) {
  const editorCopy = useWorkflowInspectorCopy().workflowEditor
  const { id: fieldId, canonicalParamId: paramId } = subBlock
  const onParamChangeRef = useRef(onParamChange)
  onParamChangeRef.current = onParamChange
  const setValue = useCallback(
    (value: any) => onParamChangeRef.current(paramId, toToolParamValue(subBlock.type, value)),
    [paramId, subBlock.type]
  )
  const options = getCheckboxListOptions(subBlock)
  if (options) {
    return (
      <CheckboxList
        blockId={blockId}
        subBlockId={fieldId}
        options={options}
        layout={subBlock.layout as 'full' | 'half' | undefined}
        disabled={disabled}
        valueById={Object.fromEntries(
          options.map((option) => [option.id, Boolean(toolParams?.[option.id])])
        )}
        onOptionChange={onParamChange}
      />
    )
  }

  const value = toToolInputValue(subBlock.type, toolParams?.[paramId])
  return (
    <WorkflowFieldBinding.Provider value={{ blockId, subBlockId: fieldId, value, setValue }}>
      <SubBlock
        blockId={blockId}
        config={subBlock}
        markerTooltip={subBlock.password ? undefined : editorCopy.suppliedByYou}
        isConnecting={isConnecting}
        disabled={disabled}
        contextValues={contextValues}
      />
    </WorkflowFieldBinding.Provider>
  )
}
