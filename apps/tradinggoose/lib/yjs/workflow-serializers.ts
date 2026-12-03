import { isEqual } from 'lodash'
import type * as Y from 'yjs'

export const WORKFLOW_SUB_BLOCK_FIELDS = 'subBlockFields'

// A field and its optional parameter dependencies always change together.
export type ToolFields = Record<string, [value: any, parents?: [string, unknown][]]>
export type ToolRows = Record<string, ToolFields>

// [id] holds initial values. [id, generation, field] holds a later edit, or [] for a cleared field.
export function readToolRows(entries: Y.Map<any>): ToolRows {
  const rows: ToolRows = Object.create(null)
  for (const [key, value] of entries) {
    const [id, generation, field] = JSON.parse(key) as [string, number?, string?]
    const seed = generation === undefined ? value : entries.get(JSON.stringify([id]))
    if (!seed?.fields) continue
    const fields = (rows[id] ??= { ...seed.fields })
    if (generation !== seed.generation || field === undefined) continue
    if (value.length) fields[field] = value
    else delete fields[field]
  }
  return rows
}

export function setToolRows(entries: Y.Map<any>, rows: ToolRows, previous: ToolRows): void {
  for (const [key, value] of entries) {
    const [id, generation] = JSON.parse(key) as [string, number?]
    if (Object.hasOwn(rows, id)) continue
    if (generation !== undefined) entries.delete(key)
    // A re-added singleton must never inherit a delayed edit to the removed instance.
    else if (value.fields) entries.set(key, { generation: value.generation + 1 })
  }
  for (const [id, fields] of Object.entries(rows)) {
    const key = JSON.stringify([id])
    const generation = entries.get(key)?.generation ?? 0
    const before = previous[id]
    if (!before) {
      // Concurrent additions share defaults. Explicit edits occupy their own map keys.
      entries.set(key, { generation, fields })
      continue
    }
    for (const field of new Set([...Object.keys(before), ...Object.keys(fields)])) {
      if (!isEqual(before[field], fields[field])) {
        entries.set(JSON.stringify([id, generation, field]), fields[field] ?? [])
      }
    }
  }
}
