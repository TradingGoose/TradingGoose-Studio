import { createLogger } from '@/lib/logs/console/logger'
import { YJS_ORIGINS } from '@/lib/yjs/transaction-origins'
import { setWorkflowSubBlockValues } from '@/lib/yjs/workflow-session'
import {
  getRegisteredWorkflowSession,
  readSubBlockValue,
} from '@/lib/yjs/workflow-session-registry'
import { getSharedWorkflowSessionState } from '@/lib/yjs/workflow-shared-session'
import { getTrigger, isTriggerValid } from '@/triggers'
import { SYSTEM_SUBBLOCK_IDS } from '@/triggers/constants'

const logger = createLogger('useTriggerConfigAggregation')

export function useTriggerConfigAggregation(
  blockId: string,
  triggerId: string | undefined,
  workflowId?: string
): Record<string, any> | null {
  if (!triggerId || !blockId) {
    return null
  }

  if (!isTriggerValid(triggerId)) {
    logger.warn(`Trigger definition not found for ID: ${triggerId}`)
    return null
  }

  const triggerDef = getTrigger(triggerId)
  if (!triggerDef) {
    return null
  }

  const aggregatedConfig: Record<string, any> = {}
  let hasAnyValue = false

  triggerDef.subBlocks
    .filter((sb) => sb.mode === 'trigger' && !SYSTEM_SUBBLOCK_IDS.includes(sb.id))
    .forEach((subBlock) => {
      const fieldValue = readSubBlockValue(workflowId, blockId, subBlock.id)

      let valueToUse = fieldValue
      if (
        (fieldValue === null || fieldValue === undefined || fieldValue === '') &&
        subBlock.required &&
        subBlock.defaultValue !== undefined
      ) {
        valueToUse = subBlock.defaultValue
      }

      if (valueToUse !== null && valueToUse !== undefined && valueToUse !== '') {
        aggregatedConfig[subBlock.id] = valueToUse
        hasAnyValue = true
      }
    })

  if (!hasAnyValue) {
    return null
  }

  logger.debug('Aggregated trigger config fields', {
    blockId,
    triggerId,
    aggregatedConfig,
  })

  return aggregatedConfig
}

export function populateTriggerFieldsFromConfig(
  blockId: string,
  triggerConfig: Record<string, any> | null | undefined,
  triggerId: string | undefined,
  workflowId?: string
) {
  if (!triggerConfig || !triggerId || !blockId || !workflowId) {
    return
  }

  if (Object.keys(triggerConfig).length === 0) {
    return
  }

  if (!isTriggerValid(triggerId)) {
    return
  }

  const triggerDef = getTrigger(triggerId)
  if (!triggerDef) {
    return
  }

  const session = getRegisteredWorkflowSession(workflowId)
  const state = getSharedWorkflowSessionState(workflowId)
  if (!session?.doc || state.doc !== session.doc || state.error) return

  // Collect all writes first, then apply in a single transaction
  const writes: Array<{ blockId: string; subBlockId: string; value: any }> = []

  triggerDef.subBlocks
    .filter((sb) => sb.mode === 'trigger' && !SYSTEM_SUBBLOCK_IDS.includes(sb.id))
    .forEach((subBlock) => {
      const configValue = triggerConfig[subBlock.id]

      if (configValue !== undefined) {
        const currentValue = readSubBlockValue(workflowId, blockId, subBlock.id)

        let normalizedValue = configValue
        if (subBlock.id === 'labelIds' || subBlock.id === 'folderIds') {
          if (typeof configValue === 'string' && configValue.trim() !== '') {
            try {
              normalizedValue = JSON.parse(configValue)
            } catch {
              normalizedValue = [configValue]
            }
          } else if (
            !Array.isArray(configValue) &&
            configValue !== null &&
            configValue !== undefined
          ) {
            normalizedValue = [configValue]
          }
        }

        if (currentValue === null || currentValue === undefined || currentValue === '') {
          writes.push({ blockId, subBlockId: subBlock.id, value: normalizedValue })
        }
      }
    })

  if (writes.length === 0) return

  session.doc.transact(() => setWorkflowSubBlockValues(session.doc, writes), YJS_ORIGINS.SYSTEM)
}
