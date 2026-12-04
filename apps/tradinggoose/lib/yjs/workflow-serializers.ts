import { isEqual } from 'lodash'
import * as Y from 'yjs'

export const WORKFLOW_SUB_BLOCK_FIELDS = 'subBlockFields'
export const TOOL_LIST_ID = '[]'

// A field and its optional parameter dependencies always change together.
export type ToolFields = Record<string, [value: any, parents?: [string, unknown][]]>
type ToolRows = Record<string, ToolFields>
type ToolKey =
  | []
  | [id: string, generation: number]
  | [id: string, generation: number, field: string | null]
  | [id: string, generation: number, field: string, source: 'default']

// Removing generation n writes [id, n + 1]. Concurrent removals can only advance the generation.
export function readToolGenerations(entries: Y.Map<any>): Map<string, number> {
  if (typeof entries.get(TOOL_LIST_ID) !== 'string') {
    throw new Error('Workflow tool list is missing its shared identity')
  }
  const generations = new Map<string, number>()
  for (const [key, value] of entries) {
    if (value instanceof Y.Map) throw new Error('Unexpected nested record in workflow tool list')
    const parts = JSON.parse(key) as ToolKey
    if (parts.length !== 2) continue
    const [id, generation] = parts
    generations.set(id, Math.max(generations.get(id) ?? 0, generation))
  }
  return generations
}

export function validateWorkflowToolLists(doc: Y.Doc, transaction?: Y.Transaction): void {
  // A first remote update can record the root before getMap materializes it as a Y.Map.
  const root = doc.share.get(WORKFLOW_SUB_BLOCK_FIELDS)
  if (transaction && !root) return
  const blocks = doc.getMap<Y.Map<unknown>>(WORKFLOW_SUB_BLOCK_FIELDS)
  const changedBlocks = new Set<Y.Map<unknown>>()
  if (transaction) {
    for (const [type, keys] of transaction.changed) {
      if (type === root) {
        for (const id of keys) {
          if (id !== null && blocks.has(id)) changedBlocks.add(blocks.get(id)!)
        }
      } else if (type instanceof Y.Map) {
        const parent = type.parent
        if (parent === blocks) changedBlocks.add(type)
        else if (parent instanceof Y.Map && parent.parent === blocks) changedBlocks.add(parent)
      }
    }
  }
  for (const fields of transaction ? changedBlocks : blocks.values()) {
    for (const field of fields.values()) {
      if (field instanceof Y.Map) readToolGenerations(field)
    }
  }
}

// The seed holds config and order. Explicit fields, including clears, take priority over defaults.
export function readToolRows(entries: Y.Map<any>, defaults?: ToolRows): ToolRows {
  const generations = readToolGenerations(entries)
  const rows: ToolRows = Object.create(null)
  for (const [key, value] of entries) {
    const parts = JSON.parse(key) as ToolKey
    if (parts.length !== 3 && parts.length !== 4) continue
    const [id, generation, field, source] = parts
    if (generation !== (generations.get(id) ?? 0)) continue
    const seed = field === null ? value : entries.get(JSON.stringify([id, generation, null]))
    if (!seed) continue
    const fields = (rows[id] ??= { ...seed })
    if (field === null) continue
    if (source === 'default') {
      if (entries.has(JSON.stringify([id, generation, field]))) continue
      if (defaults) (defaults[id] ??= {})[field] = value
    }
    if (value.length) fields[field] = value
    else delete fields[field]
  }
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
    const parts = JSON.parse(key) as ToolKey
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
