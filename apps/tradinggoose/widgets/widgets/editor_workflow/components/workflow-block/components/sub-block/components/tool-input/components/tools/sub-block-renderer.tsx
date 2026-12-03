'use client'

import { useCallback, useRef } from 'react'
import { WorkflowFieldBinding } from '@/lib/yjs/use-workflow-doc'
import type { SubBlockConfig } from '@/blocks/types'
import { CheckboxList } from '@/widgets/widgets/editor_workflow/components/workflow-block/components/sub-block/components/checkbox-list'
import { SubBlock } from '@/widgets/widgets/editor_workflow/components/workflow-block/components/sub-block/sub-block'

interface ToolSubBlockRendererProps {
  blockId: string
  instanceId: string
  subBlock: SubBlockConfig & { canonicalParamId: string }
  toolParams: Record<string, any> | undefined
  contextValues: Record<string, any> | undefined
  onParamChange: (instanceId: string, paramId: string, value: any) => void
  isConnecting: boolean
  disabled: boolean
}

const JSON_VALUE_TYPES = new Set(['checkbox-list', 'grouped-checkbox-list', 'file-upload', 'table'])

const toParamValue = (type: string, value: unknown): any => {
  if (value === null || value === undefined) return ''
  if (typeof value === 'object' && !JSON_VALUE_TYPES.has(type)) return value
  return typeof value === 'string' ? value : JSON.stringify(value)
}

const toStoreValue = (type: string, value: any): any => {
  if (value === null || value === undefined || value === '') {
    return ''
  }

  if (type === 'switch') {
    return value === true || value === 'true' || value === 'True'
  }

  if (type === 'slider') {
    const numericValue = Number(value)
    return Number.isNaN(numericValue) ? '' : numericValue
  }

  if (JSON_VALUE_TYPES.has(type) && typeof value === 'string') {
    try {
      return JSON.parse(value)
    } catch {
      return value
    }
  }

  return value
}

const getCheckboxListOptions = (subBlock: SubBlockConfig) =>
  subBlock.type === 'checkbox-list' && Array.isArray(subBlock.options)
    ? (subBlock.options as { label: string; id: string }[])
    : null

export function ToolSubBlockRenderer({
  blockId,
  instanceId,
  subBlock,
  toolParams,
  contextValues,
  onParamChange,
  isConnecting,
  disabled,
}: ToolSubBlockRendererProps) {
  const { id: fieldId, canonicalParamId: paramId } = subBlock
  const onParamChangeRef = useRef(onParamChange)
  onParamChangeRef.current = onParamChange
  const setValue = useCallback(
    (value: any) =>
      onParamChangeRef.current(instanceId, paramId, toParamValue(subBlock.type, value)),
    [instanceId, paramId, subBlock.type]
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
        onOptionChange={(optionId, checked) => onParamChange(instanceId, optionId, checked)}
      />
    )
  }

  const value = toStoreValue(subBlock.type, toolParams?.[paramId])
  return (
    <WorkflowFieldBinding.Provider value={{ blockId, subBlockId: fieldId, value, setValue }}>
      <SubBlock
        blockId={blockId}
        config={subBlock}
        isConnecting={isConnecting}
        disabled={disabled}
        contextValues={contextValues}
      />
    </WorkflowFieldBinding.Provider>
  )
}
