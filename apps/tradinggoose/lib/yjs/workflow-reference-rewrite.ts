import type * as Y from 'yjs'
import {
  readWorkflowSubBlockFieldsMap,
  readWorkflowSubBlockFieldValue,
  setWorkflowSubBlockValues,
} from './workflow-session'

export function rewriteWorkflowContentReferences(
  doc: Y.Doc,
  regex: RegExp,
  replacement: string
): void {
  const fields = readWorkflowSubBlockFieldsMap(doc)
  const updates: Array<{ blockId: string; subBlockId: string; value: any }> = []
  for (const [blockId, blockFields] of fields) {
    for (const subBlockId of blockFields.keys()) {
      const currentValue = readWorkflowSubBlockFieldValue(doc, blockId, subBlockId)
      const updatedValue = rewriteWorkflowReferenceValue(currentValue, regex, replacement)
      if (updatedValue !== currentValue) updates.push({ blockId, subBlockId, value: updatedValue })
    }
  }
  setWorkflowSubBlockValues(doc, updates)
}

export function rewriteWorkflowReferenceValue(value: any, regex: RegExp, replacement: string): any {
  if (typeof value === 'string') {
    regex.lastIndex = 0
    if (regex.test(value)) {
      regex.lastIndex = 0
      return value.replace(regex, replacement)
    }
    return value
  }

  if (Array.isArray(value)) {
    let changed = false
    const result = value.map((item) => {
      const updated = rewriteWorkflowReferenceValue(item, regex, replacement)
      if (updated !== item) changed = true
      return updated
    })
    return changed ? result : value
  }

  if (value !== null && typeof value === 'object') {
    let changed = false
    const result = Object.fromEntries(
      Object.entries(value).map(([key, current]) => {
        const updated = rewriteWorkflowReferenceValue(current, regex, replacement)
        if (updated !== current) changed = true
        return [key, updated]
      })
    )
    return changed ? result : value
  }

  return value
}
