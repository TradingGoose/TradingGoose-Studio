import type React from 'react'
import { memo, useEffect, useId, useMemo, useRef, useState } from 'react'
import { format } from 'date-fns'
import { AlertTriangle, Info, X } from 'lucide-react'
import { MarketProviderSelector } from '@/components/market-selector/provider-selector'
import { TradingAccountSelector } from '@/components/trading-selector/account-selector'
import { TradingProviderSelector } from '@/components/trading-selector/provider-selector'
import { Label, Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui'
import { DateTimePicker, type DateTimePickerProps } from '@/components/ui/datetime-picker'
import { SimpleTimePicker } from '@/components/ui/simple-time-picker'
import { Slider } from '@/components/ui/slider'
import { Switch as UISwitch } from '@/components/ui/switch'
import {
  formatUtcDate,
  formatUtcDateTime,
  parseStoredTimeValue,
  resolveStoredDateValue,
} from '@/lib/time-format'
import { cn } from '@/lib/utils'
import { evaluateSubBlockConditionValues } from '@/lib/workflows/sub-block-conditions'
import type { SubBlockConfig } from '@/blocks/types'
import { useOAuthProviderAvailability } from '@/hooks/queries/oauth-provider-availability'
import { formatTemplate } from '@/i18n/utils'
import {
  getMarketProviderOptions,
  getMarketProviderOptionsByKind,
} from '@/providers/market/providers'
import {
  type PortfolioIdentity,
  toPortfolioValueObject,
} from '@/providers/trading/portfolio-identity'
import {
  getTradingWidgetProviderAvailabilityIds,
  getTradingWidgetProviderOptions,
} from '@/widgets/utils/trading-widget-providers'
import {
  ChannelSelectorInput,
  CheckboxList,
  Code,
  ComboBox,
  ConditionInput,
  CredentialSelector,
  DocumentSelector,
  Dropdown,
  EvalInput,
  FileSelectorInput,
  FileUpload,
  FolderSelectorInput,
  GroupedCheckboxList,
  InputFormat,
  InputMapping,
  KnowledgeBaseSelector,
  ListingSelectorInput,
  LongInput,
  McpDynamicArgs,
  McpServerSelector,
  McpToolSelector,
  OrderIdSelectorInput,
  ProjectSelectorInput,
  ResponseFormat,
  ScheduleConfig,
  ShortInput,
  SkillInput,
  Table,
  Text,
  ToolInput,
  TriggerSave,
  VariablesInput,
} from '@/widgets/widgets/editor_workflow/components/workflow-block/components/sub-block/components'
import { useWorkflowInspectorCopy } from '@/widgets/widgets/editor_workflow/copy'
import { DocumentTagEntry } from './components/document-tag-entry/document-tag-entry'
import { KnowledgeTagFilters } from './components/knowledge-tag-filters/knowledge-tag-filters'
import { useDependsOnGate } from './hooks/use-depends-on-gate'
import { useSubBlockValue } from './hooks/use-sub-block-value'

interface SubBlockProps {
  blockId: string
  config: SubBlockConfig
  isConnecting: boolean
  disabled?: boolean
  contextValues?: Record<string, any>
  markerTooltip?: string
}

function SubBlockSwitchField({
  blockId,
  subBlockId,
  title,
  disabled = false,
}: {
  blockId: string
  subBlockId: string
  title: string
  disabled?: boolean
}) {
  const [value, setValue] = useSubBlockValue<boolean>(blockId, subBlockId)
  const inputId = `${blockId}-${subBlockId}`

  return (
    <div className='flex items-center space-x-3'>
      <UISwitch
        id={inputId}
        checked={Boolean(value)}
        onCheckedChange={(checked) => {
          if (!disabled) {
            setValue(checked)
          }
        }}
        disabled={disabled}
      />
      <Label
        htmlFor={inputId}
        className='cursor-pointer font-normal text-sm leading-none peer-disabled:cursor-not-allowed peer-disabled:opacity-70'
      >
        {title}
      </Label>
    </div>
  )
}

/** Displays provider defaults for invalid clearable values without rewriting the saved setting. */
function SubBlockSliderField({
  blockId,
  subBlockId,
  title,
  min = 0,
  max = 100,
  defaultValue,
  placeholder,
  clearable = false,
  step = 0.1,
  integer = false,
  disabled = false,
}: {
  blockId: string
  subBlockId: string
  title: string
  min?: number
  max?: number
  defaultValue?: number
  placeholder?: string
  clearable?: boolean
  step?: number
  integer?: boolean
  disabled?: boolean
}) {
  const [storeValue, setStoreValue] = useSubBlockValue<number | string>(blockId, subBlockId)
  const isUnset = storeValue == null || (typeof storeValue === 'string' && !storeValue.trim())
  const numericValue = isUnset ? Number.NaN : Number(storeValue)
  const hasNumericValue = Number.isFinite(numericValue)
  const hasValidNumericValue =
    hasNumericValue &&
    numericValue >= min &&
    numericValue <= max &&
    (!integer || Number.isInteger(numericValue))
  const effectiveValue =
    hasNumericValue && (!clearable || hasValidNumericValue)
      ? numericValue
      : (defaultValue ?? (min + max) / 2)
  const normalizedValue = Math.max(
    min,
    Math.min(max, integer ? Math.round(effectiveValue) : effectiveValue)
  )
  const range = max - min || 1

  useEffect(
    /** Persists normalized values only for enabled, non-clearable sliders. */
    () => {
      if (
        !disabled &&
        !clearable &&
        (isUnset || (hasNumericValue && numericValue !== normalizedValue))
      ) {
        setStoreValue(normalizedValue)
      }
    },
    [clearable, disabled, hasNumericValue, isUnset, normalizedValue, numericValue, setStoreValue]
  )

  return (
    <div className='flex items-start gap-2'>
      <div className='relative min-w-0 flex-1 pt-2 pb-6'>
        <Slider
          aria-label={title}
          value={[normalizedValue]}
          min={min}
          max={max}
          step={integer ? 1 : step}
          onValueChange={(newValue) => {
            if (!disabled) {
              setStoreValue(integer ? Math.round(newValue[0]) : newValue[0])
            }
          }}
          disabled={disabled}
          className='[&_[data-slot=slider-thumb]]:size-4 [&_[data-slot=slider-track]]:h-1'
        />
        <div
          className='absolute text-muted-foreground text-sm'
          style={{
            left: `clamp(0%, ${((normalizedValue - min) / range) * 100}%, 100%)`,
            transform: `translateX(-${(() => {
              const percentage = ((normalizedValue - min) / range) * 100
              const bias = -25 * Math.sin((percentage * Math.PI) / 50)
              return percentage === 0 ? 0 : percentage === 100 ? 100 : 50 + bias
            })()}%)`,
            top: '24px',
          }}
        >
          {!isUnset && !hasNumericValue
            ? storeValue
            : clearable && !hasValidNumericValue && defaultValue === undefined
              ? placeholder
              : integer
                ? normalizedValue.toString()
                : normalizedValue.toFixed(1)}
        </div>
      </div>
      {clearable && !isUnset && (
        <button
          type='button'
          aria-label={`Clear ${title}`}
          className='mt-1 text-muted-foreground hover:text-foreground disabled:opacity-50'
          disabled={disabled}
          onClick={() => setStoreValue('')}
        >
          <X className='size-4' />
        </button>
      )}
    </div>
  )
}

function SubBlockTimeField({
  blockId,
  subBlockId,
  disabled = false,
}: {
  blockId: string
  subBlockId: string
  disabled?: boolean
}) {
  const [storeValue, setStoreValue] = useSubBlockValue<string>(blockId, subBlockId)
  const initialSkipRef = useRef(!storeValue)
  const dateValue = useMemo(() => parseStoredTimeValue(storeValue ?? undefined), [storeValue])

  useEffect(() => {
    initialSkipRef.current = !storeValue
  }, [storeValue])

  return (
    <SimpleTimePicker
      value={dateValue}
      onChange={(nextDate) => {
        if (disabled) return
        if (initialSkipRef.current) {
          initialSkipRef.current = false
          return
        }
        initialSkipRef.current = false
        setStoreValue(format(nextDate, 'HH:mm:ss'))
      }}
      use12HourFormat
      timePicker={{ hour: true, minute: true, second: false }}
      disabled={disabled}
    />
  )
}

function SubBlockDateTimeField({
  blockId,
  subBlockId,
  labels,
  disabled = false,
  config,
}: {
  blockId: string
  subBlockId: string
  labels: DateTimePickerProps['labels']
  disabled?: boolean
  config?: SubBlockConfig
}) {
  const [storeValue, setStoreValue] = useSubBlockValue<string>(blockId, subBlockId)
  const dateValue = useMemo(() => resolveStoredDateValue(storeValue), [storeValue])

  return (
    <DateTimePicker
      labels={labels}
      value={dateValue}
      onChange={(nextDate) => {
        if (disabled) return
        if (!nextDate) {
          setStoreValue('')
          return
        }
        setStoreValue(config?.hideTime ? formatUtcDate(nextDate) : formatUtcDateTime(nextDate))
      }}
      min={resolveStoredDateValue(config?.minDate)}
      max={resolveStoredDateValue(config?.maxDate)}
      timezone={config?.timezone}
      hideTime={config?.hideTime}
      use12HourFormat={config?.use12HourFormat}
      clearable={config?.clearable}
      timePicker={config?.timePicker}
      placeholder={config?.placeholder}
      disabled={disabled}
    />
  )
}

const readSelectorValue = (value: unknown) => {
  if (typeof value === 'string') return value.trim()
  if (value && typeof value === 'object' && 'value' in value) {
    const nestedValue = (value as { value?: unknown }).value
    return typeof nestedValue === 'string' ? nestedValue.trim() : ''
  }
  return ''
}

function useOptionValueSync(
  value: string,
  setValue: (value: string) => void,
  options: Array<{ id: string }>,
  disabled: boolean,
  autoSelectFirstOption: boolean
) {
  useEffect(() => {
    if (disabled) return

    const optionIds = options.map((option) => option.id)
    if (value && optionIds.includes(value)) return

    const nextValue = autoSelectFirstOption ? (optionIds[0] ?? '') : ''
    if (value !== nextValue) {
      setValue(nextValue)
    }
  }, [autoSelectFirstOption, disabled, options, setValue, value])
}

function SubBlockMarketProviderSelector({
  blockId,
  config,
  disabled,
  contextValues,
}: {
  blockId: string
  config: SubBlockConfig
  disabled: boolean
  contextValues?: Record<string, any>
}) {
  const [value, setValue] = useSubBlockValue<string>(blockId, config.id)
  const { finalDisabled } = useDependsOnGate(blockId, config, { disabled, contextValues })
  const options = useMemo(
    () =>
      config.marketProviderKind
        ? getMarketProviderOptionsByKind(config.marketProviderKind)
        : getMarketProviderOptions(),
    [config.marketProviderKind]
  )
  const selectedValue = readSelectorValue(value)

  useOptionValueSync(
    selectedValue,
    setValue,
    options,
    finalDisabled,
    config.autoSelectFirstOption !== false
  )

  return (
    <TooltipProvider>
      <MarketProviderSelector
        value={selectedValue}
        options={options}
        onChange={setValue}
        disabled={finalDisabled}
        placeholder={config.placeholder}
        variant='form'
      />
    </TooltipProvider>
  )
}

function SubBlockTradingProviderSelector({
  blockId,
  config,
  disabled,
  contextValues,
}: {
  blockId: string
  config: SubBlockConfig
  disabled: boolean
  contextValues?: Record<string, any>
}) {
  const kind = config.tradingProviderKind ?? 'order'
  const [value, setValue] = useSubBlockValue<string>(blockId, config.id)
  const { finalDisabled } = useDependsOnGate(blockId, config, { disabled, contextValues })
  const availabilityIds = useMemo(() => getTradingWidgetProviderAvailabilityIds(kind), [kind])
  const availabilityQuery = useOAuthProviderAvailability(availabilityIds, !finalDisabled)
  const options = useMemo(
    () =>
      availabilityQuery.data ? getTradingWidgetProviderOptions(kind, availabilityQuery.data) : [],
    [kind, availabilityQuery.data]
  )
  const selectedValue = readSelectorValue(value)

  useOptionValueSync(
    selectedValue,
    setValue,
    options,
    finalDisabled || availabilityQuery.isLoading,
    config.autoSelectFirstOption !== false
  )

  return (
    <TooltipProvider>
      <TradingProviderSelector
        value={selectedValue}
        options={options}
        onChange={setValue}
        disabled={finalDisabled || availabilityQuery.isLoading}
        placeholder={config.placeholder}
        variant='form'
      />
    </TooltipProvider>
  )
}

function SubBlockTradingAccountSelector({
  blockId,
  config,
  disabled,
  contextValues,
}: {
  blockId: string
  config: SubBlockConfig
  disabled: boolean
  contextValues?: Record<string, any>
}) {
  const providerFieldId = config.tradingProviderFieldId ?? 'provider'
  const [value, setValue] = useSubBlockValue<PortfolioIdentity | ''>(blockId, config.id)
  const [storeProviderValue] = useSubBlockValue<string>(blockId, providerFieldId)
  const [requestedServiceId, setRequestedServiceId] = useState<string | null>(null)
  const { finalDisabled } = useDependsOnGate(blockId, config, { disabled, contextValues })
  const providerId =
    readSelectorValue(contextValues?.[providerFieldId]) || readSelectorValue(storeProviderValue)
  const portfolioIdentity = useMemo(() => toPortfolioValueObject(value), [value])

  useEffect(() => {
    setRequestedServiceId(null)
  }, [providerId])

  useEffect(() => {
    if (portfolioIdentity && portfolioIdentity.providerId !== providerId) {
      setValue('')
    }
  }, [portfolioIdentity, providerId, setValue])

  return (
    <TooltipProvider>
      <TradingAccountSelector
        providerId={providerId}
        serviceId={requestedServiceId ?? portfolioIdentity?.serviceId}
        portfolioIdentity={portfolioIdentity}
        disabled={finalDisabled}
        placeholder={config.placeholder}
        tooltipText={config.tooltip ?? config.description ?? 'Select trading account'}
        toolName='Trading'
        onAccountSelect={(selection) => {
          setRequestedServiceId(
            selection.serviceId ?? selection.portfolioIdentity?.serviceId ?? null
          )
          const nextIdentity = selection.portfolioIdentity
            ? toPortfolioValueObject(selection.portfolioIdentity)
            : null
          setValue(nextIdentity ?? '')
        }}
        variant='form'
      />
    </TooltipProvider>
  )
}

export const SubBlock = memo(
  /** Renders the configured field with active workflow context, permissions and value bindings. */
  function SubBlock({
    blockId,
    config,
    isConnecting,
    disabled = false,
    contextValues,
    markerTooltip,
  }: SubBlockProps) {
    const inputId = useId()
    const [isValidJson, setIsValidJson] = useState(true)
    const editorCopy = useWorkflowInspectorCopy().workflowEditor

    const handleMouseDown = (e: React.MouseEvent) => {
      e.stopPropagation()
    }

    const handleValidationChange = (isValid: boolean) => {
      setIsValidJson(isValid)
    }

    if (config.hidden) {
      return null
    }

    /** Selects the configured editor with its active context and disabled state. */
    const renderInput = () => {
      const isDisabled = disabled
      const valueContext = contextValues ?? {}

      switch (config.type) {
        case 'short-input':
          return (
            <ShortInput
              blockId={blockId}
              subBlockId={config.id}
              inputId={inputId}
              placeholder={config.placeholder}
              password={config.password}
              isConnecting={isConnecting}
              config={config}
              disabled={isDisabled}
              readOnly={config.readOnly}
              showCopyButton={config.showCopyButton}
              useWebhookUrl={config.useWebhookUrl}
            />
          )
        case 'long-input':
          return (
            <LongInput
              blockId={blockId}
              subBlockId={config.id}
              placeholder={config.placeholder}
              isConnecting={isConnecting}
              rows={config.rows}
              config={config}
              disabled={isDisabled}
            />
          )
        case 'dropdown':
          return (
            <div onMouseDown={handleMouseDown}>
              <Dropdown
                blockId={blockId}
                subBlockId={config.id}
                options={
                  typeof config.options === 'function'
                    ? config.options(valueContext)
                    : (config.options ?? [])
                }
                defaultValue={
                  typeof config.value === 'function' ? config.value(valueContext) : config.value
                }
                placeholder={config.placeholder}
                enableSearch={config.enableSearch}
                searchPlaceholder={config.searchPlaceholder}
                disabled={isDisabled}
                config={config}
                contextValues={contextValues}
              />
            </div>
          )
        case 'combobox':
          return (
            <div onMouseDown={handleMouseDown}>
              <ComboBox
                blockId={blockId}
                subBlockId={config.id}
                inputId={inputId}
                options={
                  typeof config.options === 'function'
                    ? config.options(valueContext)
                    : (config.options ?? [])
                }
                defaultValue={
                  typeof config.value === 'function' ? config.value(valueContext) : config.value
                }
                placeholder={config.placeholder}
                disabled={isDisabled}
                isConnecting={isConnecting}
                config={config}
              />
            </div>
          )
        case 'slider':
          return (
            <SubBlockSliderField
              blockId={blockId}
              subBlockId={config.id}
              title={config.title ?? config.id}
              min={config.min}
              max={config.max}
              defaultValue={
                typeof config.defaultValue === 'number' ? config.defaultValue : undefined
              }
              placeholder={config.placeholder}
              clearable={config.clearable}
              step={config.step}
              integer={config.integer}
              disabled={isDisabled}
            />
          )
        case 'table':
          return (
            <Table
              blockId={blockId}
              subBlockId={config.id}
              columns={config.columns ?? []}
              disabled={isDisabled}
            />
          )
        case 'code':
          return (
            <Code
              blockId={blockId}
              subBlockId={config.id}
              isConnecting={isConnecting}
              placeholder={config.placeholder}
              language={config.language}
              generationType={config.generationType}
              value={typeof config.value === 'function' ? config.value(valueContext) : undefined}
              disabled={isDisabled}
              onValidationChange={handleValidationChange}
              readOnly={config.readOnly}
              collapsible={config.collapsible}
              defaultCollapsed={config.defaultCollapsed}
              defaultValue={config.defaultValue}
              showCopyButton={config.showCopyButton}
              wandConfig={
                config.wandConfig || {
                  enabled: false,
                  prompt: '',
                  placeholder: '',
                }
              }
            />
          )
        case 'switch':
          return (
            <SubBlockSwitchField
              blockId={blockId}
              subBlockId={config.id}
              title={config.title ?? ''}
              disabled={isDisabled}
            />
          )
        case 'tool-input':
          return (
            <ToolInput
              blockId={blockId}
              subBlockId={config.id}
              isConnecting={isConnecting}
              disabled={isDisabled}
            />
          )
        case 'skill-input':
          return <SkillInput blockId={blockId} subBlockId={config.id} disabled={isDisabled} />
        case 'market-selector':
          return (
            <ListingSelectorInput
              blockId={blockId}
              subBlockId={config.id}
              disabled={isDisabled}
              config={config}
              contextValues={contextValues}
            />
          )
        case 'market-provider-selector':
          return (
            <SubBlockMarketProviderSelector
              blockId={blockId}
              disabled={isDisabled}
              config={config}
              contextValues={contextValues}
            />
          )
        case 'trading-provider-selector':
          return (
            <SubBlockTradingProviderSelector
              blockId={blockId}
              disabled={isDisabled}
              config={config}
              contextValues={contextValues}
            />
          )
        case 'trading-account-selector':
          return (
            <SubBlockTradingAccountSelector
              blockId={blockId}
              disabled={isDisabled}
              config={config}
              contextValues={contextValues}
            />
          )
        case 'order-id-selector':
          return (
            <OrderIdSelectorInput
              blockId={blockId}
              subBlockId={config.id}
              disabled={isDisabled}
              config={config}
            />
          )
        case 'checkbox-list':
          return (
            <CheckboxList
              blockId={blockId}
              subBlockId={config.id}
              options={config.options as { label: string; id: string }[]}
              layout={config.layout}
              disabled={isDisabled}
            />
          )
        case 'grouped-checkbox-list':
          return (
            <GroupedCheckboxList
              blockId={blockId}
              subBlockId={config.id}
              options={config.options as { label: string; id: string; group?: string }[]}
              disabled={isDisabled}
            />
          )
        case 'condition-input':
          return (
            <ConditionInput
              blockId={blockId}
              subBlockId={config.id}
              isConnecting={isConnecting}
              disabled={isDisabled}
            />
          )
        case 'eval-input':
          return <EvalInput blockId={blockId} subBlockId={config.id} disabled={isDisabled} />
        case 'time-input':
          return (
            <SubBlockTimeField blockId={blockId} subBlockId={config.id} disabled={isDisabled} />
          )
        case 'datetime-input':
          return (
            <SubBlockDateTimeField
              blockId={blockId}
              subBlockId={config.id}
              labels={editorCopy.dateTimePicker}
              disabled={isDisabled}
              config={config}
            />
          )
        case 'file-upload':
          return (
            <FileUpload
              blockId={blockId}
              subBlockId={config.id}
              acceptedTypes={config.acceptedTypes || '*'}
              multiple={config.multiple === true}
              maxSize={config.maxSize}
              disabled={isDisabled}
            />
          )
        case 'schedule-config':
          return (
            <ScheduleConfig
              blockId={blockId}
              subBlockId={config.id}
              isConnecting={isConnecting}
              disabled={isDisabled}
            />
          )
        case 'oauth-input':
          return (
            <CredentialSelector
              blockId={blockId}
              subBlock={config}
              disabled={isDisabled}
              contextValues={contextValues}
            />
          )
        case 'file-selector':
          return (
            <FileSelectorInput
              blockId={blockId}
              subBlock={config}
              disabled={isDisabled}
              contextValues={contextValues}
            />
          )
        case 'project-selector':
          return <ProjectSelectorInput blockId={blockId} subBlock={config} disabled={isDisabled} />
        case 'folder-selector':
          return <FolderSelectorInput blockId={blockId} subBlock={config} disabled={isDisabled} />
        case 'knowledge-base-selector':
          return <KnowledgeBaseSelector blockId={blockId} subBlock={config} disabled={isDisabled} />
        case 'knowledge-tag-filters':
          return (
            <KnowledgeTagFilters
              blockId={blockId}
              subBlock={config}
              disabled={isDisabled}
              isConnecting={isConnecting}
            />
          )

        case 'document-tag-entry':
          return (
            <DocumentTagEntry
              blockId={blockId}
              subBlock={config}
              disabled={isDisabled}
              isConnecting={isConnecting}
            />
          )
        case 'document-selector':
          return <DocumentSelector blockId={blockId} subBlock={config} disabled={isDisabled} />
        case 'input-format': {
          return (
            <InputFormat
              blockId={blockId}
              subBlockId={config.id}
              disabled={isDisabled}
              isConnecting={isConnecting}
              config={config}
              showValue={true}
            />
          )
        }
        case 'input-mapping': {
          return (
            <InputMapping
              blockId={blockId}
              subBlockId={config.id}
              disabled={isDisabled}
              isConnecting={isConnecting}
            />
          )
        }
        case 'variables-input': {
          return (
            <VariablesInput
              blockId={blockId}
              subBlockId={config.id}
              disabled={isDisabled}
              isConnecting={isConnecting}
            />
          )
        }
        case 'response-format':
          return (
            <ResponseFormat
              blockId={blockId}
              subBlockId={config.id}
              isConnecting={isConnecting}
              config={config}
              disabled={isDisabled}
            />
          )
        case 'channel-selector':
          return (
            <ChannelSelectorInput
              blockId={blockId}
              subBlock={config}
              disabled={isDisabled}
              contextValues={contextValues}
            />
          )
        case 'mcp-server-selector':
          return <McpServerSelector blockId={blockId} subBlock={config} disabled={isDisabled} />
        case 'mcp-tool-selector':
          return <McpToolSelector blockId={blockId} subBlock={config} disabled={isDisabled} />
        case 'mcp-dynamic-args':
          return (
            <McpDynamicArgs
              blockId={blockId}
              subBlockId={config.id}
              disabled={isDisabled}
              isConnecting={isConnecting}
            />
          )
        case 'text':
          return (
            <Text
              blockId={blockId}
              subBlockId={config.id}
              content={
                typeof config.value === 'function'
                  ? (config.value(valueContext) ?? '')
                  : (config.defaultValue as string) || ''
              }
            />
          )
        case 'trigger-save':
          return <TriggerSave blockId={blockId} subBlockId={config.id} disabled={isDisabled} />
        default:
          return (
            <div>{formatTemplate(editorCopy.unknownInputType, { type: String(config.type) })}</div>
          )
      }
    }

    const required =
      config.required !== undefined &&
      evaluateSubBlockConditionValues(config.required, contextValues ?? {})

    const showLabel =
      Boolean(config.title) &&
      config.type !== 'switch' &&
      config.type !== 'market-selector' &&
      config.type !== 'order-id-selector' &&
      config.type !== 'trigger-save'
    const tooltipText = config.tooltip || config.description

    return (
      <div className={cn('space-y-[6px] pt-[2px]')} onMouseDown={handleMouseDown}>
        {showLabel && (
          <Label
            htmlFor={
              config.type === 'combobox' || config.type === 'short-input' ? inputId : undefined
            }
            className='flex items-center gap-1'
          >
            {config.title}
            {required && (
              <Tooltip>
                <TooltipTrigger render={<span className='cursor-help text-red-500'>*</span>} />
                <TooltipContent side='top'>
                  <p>{markerTooltip ?? editorCopy.requiredField}</p>
                </TooltipContent>
              </Tooltip>
            )}
            {config.id === 'responseFormat' && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <AlertTriangle
                      className={cn(
                        'h-4 w-4 cursor-pointer text-destructive',
                        !isValidJson ? 'opacity-100' : 'opacity-0'
                      )}
                    />
                  }
                />
                <TooltipContent side='top'>
                  <p>{editorCopy.invalidJson}</p>
                </TooltipContent>
              </Tooltip>
            )}
            {tooltipText && (
              <Tooltip>
                <TooltipTrigger
                  render={<Info className='h-4 w-4 cursor-pointer text-muted-foreground' />}
                />
                <TooltipContent
                  side='top'
                  className='max-w-[400px] select-text whitespace-pre-wrap'
                >
                  {tooltipText.split('\n').map((line, idx) => (
                    <p
                      key={idx}
                      className={idx === 0 ? 'mb-1 text-sm' : 'text-muted-foreground text-xs'}
                    >
                      {line}
                    </p>
                  ))}
                </TooltipContent>
              </Tooltip>
            )}
          </Label>
        )}
        {renderInput()}
      </div>
    )
  },
  (prevProps, nextProps) => {
    // Custom comparison to prevent unnecessary re-renders
    return (
      prevProps.blockId === nextProps.blockId &&
      prevProps.config === nextProps.config &&
      prevProps.isConnecting === nextProps.isConnecting &&
      prevProps.disabled === nextProps.disabled &&
      prevProps.contextValues === nextProps.contextValues &&
      prevProps.markerTooltip === nextProps.markerTooltip
    )
  }
)
