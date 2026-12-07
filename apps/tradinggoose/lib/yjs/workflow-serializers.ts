import { isEqual } from 'lodash'
import * as Y from 'yjs'
import { getWorkflowGraphIssue } from '@/stores/workflows/workflow/utils'

export const WORKFLOW_SUB_BLOCK_FIELDS = 'subBlockFields'
export const WORKFLOW_BLOCK_STATE = '$block'
export const WORKFLOW_BLOCK_DELETED = '$deleted'
export const TOOL_LIST_ID = '[]'

export class WorkflowGraphConflictError extends Error {}

export function readWorkflowSubBlockFieldsMap(doc: Y.Doc): Y.Map<Y.Map<any>> {
  if (doc.getMap('workflow').has('blocks')) throw new Error('Incompatible workflow block layout')
  return doc.getMap(WORKFLOW_SUB_BLOCK_FIELDS)
}

// A field and its optional parameter dependencies always change together.
export type ToolFields = Record<string, [value: any, parents?: [string, unknown][]]>
type ToolRows = Record<string, ToolFields>
type ToolKey =
  | []
  | [id: string, generation: number]
  | [id: string, generation: number, field: string | null]
  | [id: string, generation: number, field: string, source: 'default']

function parseToolKey(key: string): ToolKey {
  const parts = JSON.parse(key)
  if (!Array.isArray(parts)) return []
  const [id, generation, field, source] = parts
  if (!id || typeof id !== 'string' || !Number.isSafeInteger(generation) || generation < 0)
    return []
  if (
    parts.length === 2 ||
    (parts.length === 3 && (field === null || typeof field === 'string')) ||
    (parts.length === 4 && typeof field === 'string' && source === 'default')
  )
    return parts as ToolKey
  return []
}

// Removing generation n writes [id, n + 1]. Concurrent removals can only advance the generation.
export function readToolGenerations(entries: Y.Map<any>): Map<string, number> {
  if (typeof entries.get(TOOL_LIST_ID) !== 'string') {
    throw new Error('Workflow tool list is missing its shared identity')
  }
  const generations = new Map<string, number>()
  for (const [key, value] of entries) {
    if (value instanceof Y.Map) throw new Error('Unexpected nested record in workflow tool list')
    const parts = parseToolKey(key)
    if (parts.length !== 2 || value !== true) continue
    const [id, generation] = parts
    generations.set(id, Math.max(generations.get(id) ?? 0, generation))
  }
  return generations
}

export function validateWorkflowToolLists(
  toolFields: (type: string) => ReadonlyArray<{ id: string }>,
  doc: Y.Doc,
  transaction?: Y.Transaction
): void {
  // A first remote update can record the root before getMap materializes it as a Y.Map.
  const root = doc.share.get(WORKFLOW_SUB_BLOCK_FIELDS)
  const workflow = doc.share.get('workflow')
  const fieldsByBlock = readWorkflowSubBlockFieldsMap(doc)
  const changed = new Map<string, boolean>()
  let topologyChanged = !transaction
  if (transaction) {
    for (const [type, keys] of transaction.changed) {
      if (type === root) {
        topologyChanged = true
        for (const id of keys) if (id !== null) changed.set(id, true)
      } else if (type === workflow && keys.has('edges')) {
        topologyChanged = true
      } else if (type instanceof Y.Map) {
        const parent = type.parent
        const fields = parent === fieldsByBlock ? type : parent
        if (fields instanceof Y.Map && fields.parent === fieldsByBlock && fields._item?.parentSub) {
          const id = fields._item.parentSub
          if (
            type === fields &&
            (keys.has(WORKFLOW_BLOCK_STATE) || keys.has(WORKFLOW_BLOCK_DELETED))
          )
            topologyChanged = true
          const structureOnly = type === fields && keys.size === 1 && keys.has(WORKFLOW_BLOCK_STATE)
          if (!changed.get(id)) changed.set(id, !structureOnly)
        }
      }
    }
  }
  for (const id of transaction ? changed.keys() : fieldsByBlock.keys()) {
    if (!fieldsByBlock.has(id)) continue
    const fields = fieldsByBlock.get(id)!
    const block = fields.get(WORKFLOW_BLOCK_STATE)
    if (!block || typeof block.type !== 'string' || !block.type)
      throw new Error('Missing workflow block structure')
    if (fields.has(WORKFLOW_BLOCK_DELETED)) {
      if (fields.get(WORKFLOW_BLOCK_DELETED) !== true) throw new Error('Invalid block deletion')
      continue
    }
    for (const field of toolFields(block.type)) {
      if (!(fields.get(field.id) instanceof Y.Map)) throw new Error('Missing workflow tool list')
    }
    if (!transaction || changed.get(id)) {
      for (const value of fields.values()) if (value instanceof Y.Map) readToolRows(value)
    }
  }
  if (topologyChanged) {
    const blocks = Object.fromEntries(
      Array.from(fieldsByBlock)
        .filter(([, fields]) => !fields.get(WORKFLOW_BLOCK_DELETED))
        .map(([id, fields]) => [id, fields.get(WORKFLOW_BLOCK_STATE)])
    )
    const issue = getWorkflowGraphIssue(blocks, doc.getMap<any>('workflow').get('edges') ?? [])
    if (issue) throw new WorkflowGraphConflictError(issue)
  }
}

function validToolField(field: string, entry: unknown): boolean {
  if (!Array.isArray(entry)) return false
  const [value, parents] = entry
  if (field === 'config')
    return entry.length === 1 && typeof value?.instanceId === 'string' && value.instanceId !== ''
  if (field === 'order') return entry.length === 1 && Number.isSafeInteger(value) && value >= 0
  return (
    entry.length <= 1 ||
    (entry.length === 2 &&
      Array.isArray(parents) &&
      parents.every(
        (pair) => Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string'
      ))
  )
}

// The seed holds config and order. Explicit fields, including clears, take priority over defaults.
export function readToolRows(entries: Y.Map<any>, defaults?: ToolRows): ToolRows {
  const generations = readToolGenerations(entries)
  const rows: ToolRows = Object.create(null)
  for (const [key, value] of entries) {
    const parts = parseToolKey(key)
    if (parts.length !== 3 && parts.length !== 4) continue
    const [id, generation, field, source] = parts
    if (generation !== (generations.get(id) ?? 0)) continue
    const seed = field === null ? value : entries.get(JSON.stringify([id, generation, null]))
    if (
      field === null &&
      (!validToolField('config', seed?.config) || !validToolField('order', seed?.order))
    ) {
      throw new Error('Invalid workflow tool seed')
    }
    if (!seed) continue
    const fields = (rows[id] ??= { config: seed.config, order: seed.order })
    if (field === null) continue
    if (!validToolField(field, value)) throw new Error('Invalid workflow tool field')
    if (source === 'default') {
      if (entries.has(JSON.stringify([id, generation, field]))) continue
      if (defaults) (defaults[id] ??= {})[field] = value
    }
    if (value.length) fields[field] = value
    else delete fields[field]
  }
  const ids = Object.values(rows).map((row) => row.config[0].instanceId)
  if (new Set(ids).size !== ids.length) throw new Error('Duplicate workflow tool instance ID')
  return rows
}

export function setToolRows(
  entries: Y.Map<any>,
  rows: ToolRows,
  previous: ToolRows,
  defaults?: ToolRows
): void {
  const generations = readToolGenerations(entries)
  for (const [id, before] of Object.entries(previous)) {
    if (Object.hasOwn(rows, id) && rows[id].config[0].instanceId === before.config[0].instanceId) {
      continue
    }
    const next = (generations.get(id) ?? 0) + 1
    entries.set(JSON.stringify([id, next]), true)
    generations.set(id, next)
  }
  for (const key of entries.keys()) {
    const parts = parseToolKey(key)
    if (parts.length && parts[1] < (generations.get(parts[0]) ?? 0)) entries.delete(key)
  }
  for (const [id, fields] of Object.entries(rows)) {
    const generation = generations.get(id) ?? 0
    let before = previous[id]
    if (!before || before.config[0].instanceId !== fields.config[0].instanceId) {
      before = { order: fields.order, config: fields.config }
      entries.set(JSON.stringify([id, generation, null]), before)
    }
    for (const field of new Set([...Object.keys(before), ...Object.keys(fields)])) {
      if (!isEqual(before[field], fields[field])) {
        const key = [id, generation, field]
        if (fields[field] && isEqual(defaults?.[id]?.[field], fields[field])) key.push('default')
        entries.set(JSON.stringify(key), fields[field] ?? [])
      }
    }
  }
}
